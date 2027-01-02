#include "sensors/usbip.hpp"
#ifdef __linux__
#include "core/system.hpp"
#include "platform/wsl/elevation.hpp"
#include <csignal>
#include <unistd.h>
#endif

namespace sm::usbip::session_tests {
namespace {
int assertions = 0;
void check(bool ok, const string &message) {
    ++assertions;
    if (!ok) throw std::runtime_error(message);
}
template<class F> string expectThrow(F f, const string &label) {
    try { f(); }
    catch (const std::exception &error) { check(true,label); return error.what(); }
    check(false,"expected exception: "+label);
    return {};
}

#ifdef __linux__
struct FakeGuest final : Guest {
    Ports table{{0,{"hs",4,0,"0","0-0"}},{8,{"ss",4,0,"0","0-0"}}};
    std::set<string> aliases;
    Ports ports() override { return table; }
    bool present(const string &) override { return false; }
    void loadModules(const Strings &) override {}
    int attach(const Options &request, const std::set<int> &avoid, const Ready &ready) override {
        if (request.reverse) ready(42817);
        int speed = serialBus(request.bus) ? 3 : 5;
        int port = freePort(table,speed,avoid);
        require(port >= 0,"no free port");
        table[port] = {speed == 3 ? "hs" : "ss",6,speed,"00010001","3-"+to_string(port+1)};
        return port;
    }
    void detach(int port) override { table[port].state = 4; table[port].local = "0-0"; }
    Discovery discover(const string &, const string &protocol) override {
        if (protocol == "uvc") return {"0c45:6366",{"/dev/video1"}};
        return {"0483:5740",{"/dev/ttyACM0"}};
    }
    string access(const Strings &, const string &) override { return {}; }
    void link(const string &, const string &) override {}
    bool unlink(const string &, const string &) override { return false; }
    void addLoopbackAlias(const string &cidr) override { require(aliases.insert(cidr).second,"duplicate alias"); }
    void removeLoopbackAlias(const string &cidr) override { require(aliases.erase(cidr) == 1,"missing alias"); }
};

void runLinux() {
    std::signal(SIGPIPE,SIG_IGN);
    const auto self = utf8(executablePath());
    auto dir = fs::absolute("tmp/usbip-session-test")/randomToken(8);
    auto state = dir/"usbip.json";
    const Strings video{"--host","127.0.0.1","--bus","1-1","--reverse"};
    const Strings lidarPair{"198.51.100.50/32","198.51.100.145/32"};
    auto emit = [&](const string &text) { return Strings{self,"--emit-stderr",text}; };
    auto fake = [&] { return Strings{self,"--fake"}; };

    // 1. pkexec missing polkit agent falls back once to sudo-equivalent launcher and succeeds.
    {
        int primaryCalls = 0, fallbackCalls = 0;
        Session helper(state,
            [&] { ++primaryCalls; return emit("Error executing command as another user: No authentication agent found."); },
            [&] { ++fallbackCalls; return fake(); });
        auto result = helper.request(video,[](int port) { check(port == 42817,"fallback reverse port"); });
        check(result.at("attached").size() == 1,"fallback attach succeeded");
        helper.loopback(lidarPair,true);
        check(primaryCalls == 1 && fallbackCalls == 1,"fallback reused across USB/IP and loopback");
        helper.shutdown();
    }

    // 2. Missing polkit agent + failed sudo fallback surfaces both causes and guidance without retrying.
    {
        int primaryCalls = 0, fallbackCalls = 0;
        Session helper(state,
            [&] { ++primaryCalls; return emit("Error executing command as another user: No authentication agent found."); },
            [&] { ++fallbackCalls; return emit("sudo: a password is required"); });
        auto err = expectThrow([&] { helper.request(video,[](int){}); },"no-agent + sudo failure");
        check(err.find("USB/IP 助手已退出") != string::npos,"keeps helper exit prefix");
        check(err.find("No authentication agent found.") != string::npos,"includes pkexec stderr");
        check(err.find("sudo: a password is required") != string::npos,"includes sudo stderr");
        check(err.find("lxpolkit") != string::npos && err.find("sudo") != string::npos,"mentions both remedies");
        auto blockedErr = expectThrow([&] { helper.loopback(lidarPair,true); },"blocked after failed fallback");
        check(blockedErr.find("请重新开启外设以授权") != string::npos,"blocks retry storm");
        check(primaryCalls == 1 && fallbackCalls == 1,"single attempt on each launcher");
    }

    // 3. Cannot open display also triggers one-shot fallback.
    {
        int fallbackCalls = 0;
        Session helper(state,
            [&] { return emit("Cannot open display: :99"); },
            [&] { ++fallbackCalls; return fake(); });
        helper.loopback(lidarPair,true);
        check(fallbackCalls == 1,"display error fell back once");
        helper.shutdown();
    }

    // 4. NoNewPrivs / setuid restriction must NOT fall back to sudo and must surface real stderr.
    {
        int fallbackCalls = 0;
        Session helper(state,
            [&] { return emit("pkexec must be setuid root"); },
            [&] { ++fallbackCalls; return fake(); });
        auto err = expectThrow([&] { helper.request(video,[](int){}); },"setuid root error");
        check(fallbackCalls == 0,"NoNewPrivs must not fall back");
        check(err.find("USB/IP 助手已退出") != string::npos,"matches contract prefix");
        check(err.find("pkexec must be setuid root") != string::npos,"surfaces setuid stderr");
    }

    // 5. Explicit user dismissal must NOT fall back to sudo.
    {
        int fallbackCalls = 0;
        Session helper(state,
            [&] { return emit("Error executing command as another user: Request dismissed"); },
            [&] { ++fallbackCalls; return fake(); });
        auto err = expectThrow([&] { helper.request(video,[](int){}); },"dismissed error");
        check(fallbackCalls == 0,"dismissed auth must not fall back");
        check(err.find("USB/IP 授权取消或助手已退出") != string::npos,"matches cancel prefix");
    }

    // 6. Direct sudo failure without fallback surfaces password-required guidance.
    {
        Session helper(state,[&] { return emit("sudo: a password is required"); });
        auto err = expectThrow([&] { helper.request(video,[](int){}); },"direct sudo error");
        check(err.find("USB/IP 助手已退出") != string::npos,"sudo error prefix");
        check(err.find("sudo: a password is required") != string::npos,"sudo stderr preserved");
        check(err.find("lxpolkit") != string::npos,"sudo error mentions polkit");
    }

    // 7. Stderr flushed shortly after stdout closes is still captured cleanly.
    {
        Session helper(state,[&] { return Strings{self,"--delayed-stderr","custom helper failure\nline two"}; });
        auto err = expectThrow([&] { helper.request(video,[](int){}); },"delayed stderr");
        check(err.find("USB/IP 助手已退出") != string::npos,"delayed stderr prefix");
        check(err.find("custom helper failure line two") != string::npos,"multiline stderr collapsed cleanly");
    }

    // 8. Empty stderr keeps legacy fallback message.
    {
        Session helper(state,[] { return Strings{"/bin/false"}; });
        auto err = expectThrow([&] { helper.request(video,[](int){}); },"empty stderr");
        check(err == "USB/IP 授权取消或助手已退出","empty stderr fallback message");
    }

    // 9. UTF-16LE stderr (without BOM) is decoded cleanly before collapsing whitespace.
    {
        Session helper(state,[&] { return Strings{self,"--emit-utf16-stderr","WSL interop failed\r\nsecond line"}; });
        auto err = expectThrow([&] { helper.request(video,[](int){}); },"utf16le stderr");
        check(err.find("USB/IP 助手已退出") != string::npos,"utf16le stderr prefix");
        check(err.find("WSL interop failed second line") != string::npos,"utf16le stderr decoded cleanly");
    }

    // 10. UTF-16LE stderr with BOM and CJK text is decoded to clean UTF-8 without garble.
    {
        Session helper(state,[&] { return Strings{self,"--emit-utf16-bom-cjk"}; });
        auto err = expectThrow([&] { helper.request(video,[](int){}); },"utf16le bom cjk stderr");
        check(err.find("USB/IP 助手已退出：Error: 分发版不存在") != string::npos,"utf16le bom cjk decoded cleanly");
    }

    // 11. Hung helper process is terminated promptly on teardown without blocking 6 seconds.
    {
        Session helper(state,[&] { return Strings{self,"--hang-on-shutdown"}; });
        helper.loopback(lidarPair,true);
        const auto t0 = Clock::now();
        helper.shutdown();
        const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - t0).count();
        check(elapsed < 4000,"hung helper terminated promptly without 6s stall");
    }

    // 12. Dead idle helper is detected via exited() before request()/loopback() write to a broken pipe.
    {
        int starts = 0;
        Session helper(state,[&] { ++starts; return Strings{self,"--exit-after-one"}; });
        helper.loopback(lidarPair,true);
        std::this_thread::sleep_for(std::chrono::milliseconds(80));
        auto delErr = expectThrow([&] { helper.loopback(lidarPair,false); },"dead helper detected on del");
        check(delErr.find("请重新开启外设以授权") != string::npos,"dead helper resets process cleanly");
        helper.loopback(lidarPair,true);
        check(starts == 2,"fresh helper starts cleanly after exited() reset");
        helper.shutdown();
    }

    fs::remove_all(dir.parent_path());
}

void runWslElevationTests() {
    using sm::platform::wsl::Probe;
    using sm::platform::wsl::tryElevationPlan;
    const fs::path exe = "/opt/sim master/SimMaster.Engine";
    auto makeProbe = [](string kernel, std::map<string,string> env, std::set<string> sockets, std::set<string> execs) {
        return Probe{
            [env=std::move(env)](const char *name) -> string {
                auto it = env.find(name);
                return it == env.end() ? string{} : it->second;
            },
            [kernel=std::move(kernel)]() -> string { return kernel; },
            [sockets=std::move(sockets)](const string &path) -> bool { return sockets.contains(path); },
            [execs=std::move(execs)](const string &path) -> bool { return execs.contains(path); },
        };
    };

    const string interop = "/run/WSL/42_interop";
    const string pathWsl = "/mnt/c/Windows/system32/wsl.exe";
    const string sys32Wsl = "/mnt/c/Windows/System32/wsl.exe";
    const string progFilesWsl = "/mnt/c/Program Files/WSL/wsl.exe";
    const std::map<string,string> baseEnv{
        {"WSL_INTEROP", interop},
        {"WSL_DISTRO_NAME", "ubuntu24"},
        {"PATH", ":/usr/bin:/mnt/c/Windows/system32/:"},
    };

    // 1. Non-WSL kernel returns nullopt even with all WSL env vars and wsl.exe present.
    {
        auto probe = makeProbe("6.8.0-45-generic", baseEnv, {interop}, {pathWsl, sys32Wsl});
        check(!tryElevationPlan(exe, probe).has_value(), "non-WSL kernel returns nullopt");
    }

    // 2. Missing WSL_INTEROP or non-socket interop path returns nullopt.
    {
        auto noInteropEnv = baseEnv;
        noInteropEnv.erase("WSL_INTEROP");
        auto probeMissing = makeProbe("6.18.58.1-microsoft-standard-WSL2", noInteropEnv, {interop}, {pathWsl});
        check(!tryElevationPlan(exe, probeMissing).has_value(), "missing WSL_INTEROP returns nullopt");

        auto probeNotSock = makeProbe("6.18.58.1-microsoft-standard-WSL2", baseEnv, {}, {pathWsl});
        check(!tryElevationPlan(exe, probeNotSock).has_value(), "non-socket WSL_INTEROP returns nullopt");
    }

    // 3. Empty, leading-dash, control-char, or oversized WSL_DISTRO_NAME returns nullopt.
    for (const string &badDistro : Strings{"", "-ubuntu24", "ubuntu\n24", "ubuntu\t24", string("ubuntu") + char(0x7f), string(256, 'u')}) {
        auto env = baseEnv;
        env["WSL_DISTRO_NAME"] = badDistro;
        auto probe = makeProbe("6.18.58.1-microsoft-standard-WSL2", env, {interop}, {pathWsl});
        check(!tryElevationPlan(exe, probe).has_value(), "invalid WSL_DISTRO_NAME rejected");
    }

    // 4. Finds wsl.exe via PATH (case-insensitive Microsoft kernel) and builds exact ElevationPlan.
    {
        auto probe = makeProbe("5.15.146.1-Microsoft-standard-WSL2", baseEnv, {interop}, {pathWsl});
        auto plan = tryElevationPlan(exe, probe);
        check(plan.has_value(), "PATH wsl.exe produces ElevationPlan");
        const Strings expected{pathWsl, "-d", "ubuntu24", "-u", "root", "--exec", utf8(exe), "usbip"};
        check(plan->primary == expected, "PATH wsl.exe exact argv");
        check(plan->fallback.empty(), "WSL plan has empty fallback");
        check(!plan->fallbackOnMissingPolkitAgent, "WSL plan disables polkit fallback");
    }

    // 5. Falls back to /mnt/c/Windows/System32/wsl.exe when PATH has no wsl.exe.
    {
        auto env = baseEnv;
        env["PATH"] = "/usr/local/bin:/usr/bin";
        auto probe = makeProbe("6.18.58.1-microsoft-standard-WSL2", env, {interop}, {sys32Wsl});
        auto plan = tryElevationPlan(exe, probe);
        check(plan.has_value(), "System32 fallback produces ElevationPlan");
        const Strings expected{sys32Wsl, "-d", "ubuntu24", "-u", "root", "--exec", utf8(exe), "usbip"};
        check(plan->primary == expected, "System32 fallback exact argv");
        check(!plan->fallbackOnMissingPolkitAgent, "System32 fallback disables polkit fallback");
    }

    // 6. Falls back to /mnt/c/Program Files/WSL/wsl.exe when System32 is absent.
    {
        auto env = baseEnv;
        env["PATH"] = "/usr/bin";
        auto probe = makeProbe("6.18.58.1-microsoft-standard-WSL2", env, {interop}, {progFilesWsl});
        auto plan = tryElevationPlan(exe, probe);
        check(plan.has_value(), "Program Files WSL fallback produces ElevationPlan");
        check(plan->primary.front() == progFilesWsl, "Program Files WSL path selected");
    }

    // 7. Returns nullopt when no executable wsl.exe exists (falls back to native Linux pkexec/sudo).
    {
        auto probe = makeProbe("6.18.58.1-microsoft-standard-WSL2", baseEnv, {interop}, {});
        check(!tryElevationPlan(exe, probe).has_value(), "missing wsl.exe returns nullopt");
    }
}
#endif
} // namespace
} // namespace sm::usbip::session_tests

int main([[maybe_unused]] int argc, [[maybe_unused]] char **argv) {
    try {
#ifdef __linux__
        if (argc >= 3 && std::string_view(argv[1]) == "--emit-stderr") {
            std::cerr << argv[2] << std::endl;
            return 127;
        }
        if (argc >= 3 && std::string_view(argv[1]) == "--emit-utf16-stderr") {
            const std::string_view text(argv[2]);
            std::string bytes;
            bytes.reserve(text.size() * 2);
            for (unsigned char ch : text) {
                bytes.push_back(char(ch));
                bytes.push_back('\0');
            }
            std::cerr.write(bytes.data(), std::streamsize(bytes.size()));
            std::cerr.flush();
            return 127;
        }
        if (argc >= 2 && std::string_view(argv[1]) == "--emit-utf16-bom-cjk") {
            const std::u16string text = u"\uFEFFError: \u5206\u53D1\u7248\u4E0D\u5B58\u5728\r\n";
            std::string bytes;
            bytes.reserve(text.size() * 2);
            for (char16_t u : text) {
                bytes.push_back(char(u & 0xFFu));
                bytes.push_back(char((u >> 8) & 0xFFu));
            }
            std::cerr.write(bytes.data(), std::streamsize(bytes.size()));
            std::cerr.flush();
            return 127;
        }
        if (argc >= 2 && std::string_view(argv[1]) == "--hang-on-shutdown") {
            std::cout << R"({"ok":true,"started":true})" << std::endl;
            std::string line;
            if (std::getline(std::cin, line)) std::cout << R"({"ok":true})" << std::endl;
            std::this_thread::sleep_for(std::chrono::seconds(10));
            return 0;
        }
        if (argc >= 2 && std::string_view(argv[1]) == "--exit-after-one") {
            std::cout << R"({"ok":true,"started":true})" << std::endl;
            std::string line;
            if (std::getline(std::cin, line)) std::cout << R"({"ok":true})" << std::endl;
            return 0;
        }
        if (argc >= 3 && std::string_view(argv[1]) == "--delayed-stderr") {
            ::close(STDOUT_FILENO);
            std::this_thread::sleep_for(std::chrono::milliseconds(20));
            std::cerr << argv[2] << std::endl;
            return 127;
        }
        if ((argc == 5 || argc == 7) && std::string_view(argv[1]) == "--fake") {
            sm::usbip::session_tests::FakeGuest guest;
            return sm::usbip::serveSession(guest,argv[4],argc == 7 ? argv[6] : "");
        }
        sm::usbip::session_tests::runLinux();
        sm::usbip::session_tests::runWslElevationTests();
#endif
        std::cout << "USB/IP session checks passed: " << sm::usbip::session_tests::assertions << '\n';
        return 0;
    } catch (const std::exception &error) {
        std::cerr << "USB/IP session check failed: " << error.what() << '\n';
        return 1;
    }
}
