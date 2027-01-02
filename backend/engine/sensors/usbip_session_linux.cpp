#include "usbip.hpp"
#include "core/process.hpp"
#include "core/system.hpp"
#include "platform/elevation.hpp"

#ifdef __linux__
#include <cerrno>
#include <csignal>
#include <fcntl.h>
#include <future>
#include <poll.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

namespace sm::usbip {
namespace {
string decodeUtf16Le(string_view raw) {
    string out;
    out.reserve(raw.size() / 2);
    auto appendUtf8 = [&](uint32_t cp) {
        if (cp < 0x80u) {
            out.push_back(char(cp));
        } else if (cp < 0x800u) {
            out.push_back(char(0xC0u | (cp >> 6)));
            out.push_back(char(0x80u | (cp & 0x3Fu)));
        } else if (cp < 0x10000u) {
            out.push_back(char(0xE0u | (cp >> 12)));
            out.push_back(char(0x80u | ((cp >> 6) & 0x3Fu)));
            out.push_back(char(0x80u | (cp & 0x3Fu)));
        } else if (cp <= 0x10FFFFu) {
            out.push_back(char(0xF0u | (cp >> 18)));
            out.push_back(char(0x80u | ((cp >> 12) & 0x3Fu)));
            out.push_back(char(0x80u | ((cp >> 6) & 0x3Fu)));
            out.push_back(char(0x80u | (cp & 0x3Fu)));
        }
    };
    const size_t units = raw.size() / 2;
    for (size_t i = 0; i < units; ++i) {
        uint32_t u = uint8_t(raw[i * 2]) | (uint32_t(uint8_t(raw[i * 2 + 1])) << 8);
        if (i == 0 && u == 0xFEFFu) continue;
        if (u >= 0xD800u && u <= 0xDBFFu) {
            if (i + 1 < units) {
                uint32_t low = uint8_t(raw[(i + 1) * 2]) | (uint32_t(uint8_t(raw[(i + 1) * 2 + 1])) << 8);
                if (low >= 0xDC00u && low <= 0xDFFFu) {
                    u = 0x10000u + (((u - 0xD800u) << 10) | (low - 0xDC00u));
                    ++i;
                } else continue;
            } else continue;
        } else if (u >= 0xDC00u && u <= 0xDFFFu) {
            continue;
        }
        appendUtf8(u);
    }
    return out;
}

string cleanStderr(string_view raw) {
    string decoded;
    if (raw.find('\0') != string_view::npos) {
        decoded = decodeUtf16Le(raw);
        raw = decoded;
    }
    if (raw.starts_with("\xEF\xBB\xBF")) raw.remove_prefix(3);
    string out;
    out.reserve(std::min<size_t>(raw.size(), 304));
    bool space = true;
    for (unsigned char ch : raw) {
        if (ch == '\r' || ch == '\n' || ch == '\t' || ch == ' ') {
            if (!space && out.size() < 300) { out.push_back(' '); space = true; }
            continue;
        }
        if (ch < 32 || ch == 127) continue;
        if (out.size() >= 300 && (ch & 0xC0u) != 0x80u) break;
        out.push_back(char(ch));
        space = false;
    }
    return trim(out);
}

bool isMissingPolkitAgent(string_view detail) {
    const auto low = lower(string(detail));
    return low.find("no authentication agent") != string::npos ||
           low.find("cannot open display") != string::npos ||
           low.find("could not connect to display") != string::npos ||
           low.find("unable to init server") != string::npos ||
           low.find("error creating textual authentication agent") != string::npos ||
           low.find("error registering local authentication agent") != string::npos ||
           detail.find("未找到认证代理") != string::npos ||
           detail.find("找不到身份验证代理") != string::npos;
}

string formatHelperExit(const string &detail) {
    if (detail.empty()) return "USB/IP 授权取消或助手已退出";
    const auto low = lower(detail);
    if (low.find("request dismissed") != string::npos || low.find("authentication dismissed") != string::npos)
        return "USB/IP 授权取消或助手已退出（已取消系统权限授权）";
    if (isMissingPolkitAgent(detail))
        return "USB/IP 助手已退出：未找到 Polkit 图形授权代理（" + detail +
               "），请安装并启动 polkit 代理（如 lxpolkit）或配置免密 sudo";
    if (low.find("pkexec must be setuid root") != string::npos || low.find("no new privileges") != string::npos)
        return "USB/IP 助手已退出：系统提权受限（" + detail + "）";
    if (low.find("password is required") != string::npos || detail.find("需要密码") != string::npos)
        return "USB/IP 助手已退出：免密 sudo 不可用（" + detail +
               "），请在桌面会话启动 polkit 代理（如 lxpolkit）或配置免密 sudo";
    return "USB/IP 助手已退出：" + detail;
}

string formatNoAgentFallbackError(const string &pkexecDetail, const string &sudoDetail) {
    const string sudoReason = sudoDetail.empty() ? "sudo -n 执行失败" : sudoDetail;
    return "USB/IP 助手已退出：未找到 Polkit 图形授权代理（" + pkexecDetail +
           "），回退免密 sudo 也失败（" + sudoReason +
           "）；请安装并启动 polkit 代理（如 lxpolkit）或配置免密 sudo";
}

struct HelperExit final : std::runtime_error {
    string stderrDetail;
    explicit HelperExit(string detail)
        : std::runtime_error(formatHelperExit(detail)), stderrDetail(std::move(detail)) {}
};

// Shared elevation command normalization & missing-polkit-agent fallback used by
// both persistent Session daemons and one-shot CLI elevated() commands.
Strings normalizeElevationCommand(Strings command) {
    require(!command.empty(), "USB/IP 助手命令为空");
    if (command.front() == "/usr/bin/pkexec" &&
        (command.size() < 2 || command[1] != "--disable-internal-agent")) {
        command.insert(command.begin() + 1, "--disable-internal-agent");
    }
    return command;
}

template<class Attempt>
auto runWithElevationFallback(Strings primary, std::function<Strings()> fallbackBuilder, bool canFallback, Attempt &&attempt) {
    try {
        return attempt(normalizeElevationCommand(std::move(primary)));
    } catch (const HelperExit &first) {
        if (!canFallback || !isMissingPolkitAgent(first.stderrDetail)) throw;
        try {
            return attempt(normalizeElevationCommand(fallbackBuilder()));
        } catch (const HelperExit &second) {
            throw std::runtime_error(formatNoAgentFallbackError(first.stderrDetail, second.stderrDetail));
        }
    }
}

struct FdPipe {
    int ends[2];
    FdPipe() { require(!::pipe2(ends, O_CLOEXEC), "无法创建 USB/IP 管道"); }
    FdPipe(const FdPipe &) = delete;
    void close(int side) { if (ends[side] >= 0) ::close(std::exchange(ends[side], -1)); }
    ~FdPipe() { close(0); close(1); }
};
} // namespace

// One sensor worker issues requests synchronously. All pipe ends are close-on-exec
// so launching another engine child cannot keep this session alive.
struct Session::Process {
    struct WaitState {
        std::mutex mutex;
        bool reaped = false;
    };
    FdPipe input, output, errorOutput;
    pid_t pid = -1;
    std::shared_ptr<WaitState> waitState = std::make_shared<WaitState>();
    std::future<void> reaped;
    bool abortOnDestroy = false;
    string pending, stderrText;

    explicit Process(Strings command) {
        require(!command.empty(), "USB/IP 助手命令为空");
        std::vector<char *> argv;
        for (auto &part : command) argv.push_back(part.data());
        argv.push_back(nullptr);
        require(!::fcntl(input.ends[1], F_SETFL, O_NONBLOCK), "无法设置 USB/IP 管道");
        require(!::fcntl(errorOutput.ends[0], F_SETFL, O_NONBLOCK), "无法设置 USB/IP 管道");
        posix_spawn_file_actions_t actions;
        require(!posix_spawn_file_actions_init(&actions), "无法初始化 USB/IP 助手");
        auto error = posix_spawn_file_actions_adddup2(&actions, input.ends[0], STDIN_FILENO);
        if (!error) error = posix_spawn_file_actions_adddup2(&actions, output.ends[1], STDOUT_FILENO);
        if (!error) error = posix_spawn_file_actions_adddup2(&actions, errorOutput.ends[1], STDERR_FILENO);
        if (!error) error = posix_spawn(&pid, argv.front(), &actions, nullptr, argv.data(), environ);
        posix_spawn_file_actions_destroy(&actions);
        if (error) throw std::system_error(error, std::generic_category(), "启动 USB/IP 助手");
        input.close(0);
        output.close(1);
        errorOutput.close(1);
        // Wait with WNOWAIT before locking to reap so signalChild() can never hit a reused PID.
        std::promise<void> done;
        reaped = done.get_future();
        std::thread([pid = this->pid, state = waitState, done = std::move(done)]() mutable {
            siginfo_t info{};
            while (::waitid(P_PID, id_t(pid), &info, WEXITED | WNOWAIT) < 0 && errno == EINTR) {}
            {
                std::lock_guard lock(state->mutex);
                while (::waitpid(pid, nullptr, 0) < 0 && errno == EINTR) {}
                state->reaped = true;
            }
            done.set_value();
        }).detach();
    }

    bool exited() const { return reaped.wait_for(0s) == std::future_status::ready; }

    int signalChild(int sig) {
        std::lock_guard lock(waitState->mutex);
        if (waitState->reaped || pid <= 0) return 0;
        return ::kill(pid, sig);
    }

    ~Process() {
        input.close(1);
        output.close(0);
        errorOutput.close(0);
        if (!abortOnDestroy && reaped.wait_for(1500ms) == std::future_status::ready) return;
        if (reaped.wait_for(0s) == std::future_status::ready) return;
        if (signalChild(SIGTERM) < 0 && errno == EPERM) {
            // Setuid root child cannot be signalled by an unprivileged parent; do not stall 6 s.
            return;
        }
        if (reaped.wait_for(400ms) == std::future_status::ready) return;
        (void)signalChild(SIGKILL);
        reaped.wait_for(400ms);
    }

    void readStderrNow() {
        if (errorOutput.ends[0] < 0) return;
        char buffer[1024];
        for (;;) {
            auto n = ::read(errorOutput.ends[0], buffer, sizeof(buffer));
            if (n > 0) {
                stderrText.append(buffer, size_t(n));
                if (stderrText.size() > 4096) {
                    stderrText.erase(0, stderrText.size() - 4096);
                    while (!stderrText.empty() && (static_cast<unsigned char>(stderrText.front()) & 0xC0u) == 0x80u)
                        stderrText.erase(0, 1);
                }
                continue;
            }
            if (n < 0 && errno == EINTR) continue;
            if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return;
            errorOutput.close(0);
            return;
        }
    }

    [[noreturn]] void failExit() {
        readStderrNow();
        const auto stop = Clock::now() + 200ms;
        while (errorOutput.ends[0] >= 0) {
            const auto ms = std::chrono::ceil<std::chrono::milliseconds>(stop - Clock::now()).count();
            if (ms <= 0) break;
            pollfd fd{errorOutput.ends[0], POLLIN, 0};
            auto n = ::poll(&fd, 1, int(ms));
            if (n < 0 && errno == EINTR) continue;
            if (n <= 0) break;
            readStderrNow();
        }
        throw HelperExit(cleanStderr(stderrText));
    }

    void waitPipe(int fd, short events, Clock::time_point deadline) {
        for (;;) {
            const auto ms = std::chrono::ceil<std::chrono::milliseconds>(deadline - Clock::now()).count();
            require(ms > 0, "USB/IP 权限请求超时");
            pollfd fds[2]{{fd, events, 0}, {errorOutput.ends[0], POLLIN, 0}};
            const nfds_t count = errorOutput.ends[0] >= 0 ? 2 : 1;
            auto n = ::poll(fds, count, int(ms));
            if (n < 0 && errno == EINTR) continue;
            require(n != 0, "USB/IP 权限请求超时");
            if (n < 0) failExit();
            if (count == 2 && fds[1].revents) readStderrNow();
            if ((fds[0].revents & events) && !(fds[0].revents & POLLERR)) return;
            if (fds[0].revents) failExit();
        }
    }

    void send(const Json &request, Clock::time_point deadline) {
        auto bytes = request.dump() + '\n';
        require(bytes.size() <= 65536, "USB/IP 请求过长");
        size_t offset = 0;
        while (offset < bytes.size()) {
            waitPipe(input.ends[1], POLLOUT, deadline);
            auto n = ::write(input.ends[1], bytes.data() + offset, bytes.size() - offset);
            if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
            if (n <= 0) failExit();
            offset += size_t(n);
        }
    }

    Json receive(const Ready &ready, Clock::time_point deadline) {
        for (;;) {
            auto end = pending.find('\n');
            if (end == string::npos) {
                waitPipe(output.ends[0], POLLIN, deadline);
                char buffer[4096];
                auto n = ::read(output.ends[0], buffer, sizeof(buffer));
                if (n < 0 && errno == EINTR) continue;
                if (n <= 0) failExit();
                pending.append(buffer, size_t(n));
                require(pending.size() <= 65536, "USB/IP 助手回复过长");
                continue;
            }
            auto reply = Json::parse(pending.substr(0, end));
            pending.erase(0, end + 1);
            if (field(reply, "ready", false)) {
                require(bool(ready), "USB/IP 反向监听事件无效");
                ready(reply.at("listenPort").get<int>());
                continue;
            }
            require(reply.at("ok").is_boolean(), "USB/IP 助手回复无效");
            return reply;
        }
    }
};

Session::Session(fs::path state, std::function<Strings()> launcher, std::function<Strings()> fallbackLauncher)
    : state(std::move(state)), launcher(std::move(launcher)), fallbackLauncher(std::move(fallbackLauncher)) {}
Session::~Session() { shutdown(); }

void Session::shutdown() {
    if (!process) return;
    if (!process->exited()) {
        try { process->send({{"method", "shutdown"}}, Clock::now() + 500ms); }
        catch (const std::exception &) { /* Closing stdin also requests cleanup. */ }
    }
    process.reset();
}

void Session::allowRetry(Clock::time_point requestedAt) {
    if (process && process->exited()) process.reset();
    if (!blocked || requestedAt >= blockedAt) blocked = false;
}

void Session::ensureStarted(std::chrono::milliseconds authTimeout) {
    if (process && process->exited()) process.reset();
    if (process) return;
    if (!state.parent_path().empty()) fs::create_directories(state.parent_path());
    const auto deadline = Clock::now() + authTimeout;
    const auto user = userName();
    auto launch = [&](Strings command) {
        command.insert(command.end(), {"--daemon", "--state-file", utf8(fs::absolute(state))});
        if (!user.empty()) command.insert(command.end(), {"--user", user});
        auto child = std::make_unique<Process>(std::move(command));
        try {
            // Never queue an operation behind an unanswered authorization prompt.
            auto hello = child->receive({}, deadline);
            require(field(hello, "started", false), "USB/IP 助手启动失败");
        } catch (...) {
            child->abortOnDestroy = true;
            throw;
        }
        process = std::move(child);
    };
    sm::platform::ElevationPlan plan;
    if (launcher) {
        plan.primary = launcher();
        plan.fallbackOnMissingPolkitAgent = bool(fallbackLauncher);
    } else {
        plan = sm::platform::resolveElevationPlan(executablePath());
        if (fallbackLauncher) plan.fallbackOnMissingPolkitAgent = true;
    }
    const bool canFallback = plan.fallbackOnMissingPolkitAgent && (bool(fallbackLauncher) || !plan.fallback.empty());
    runWithElevationFallback(
        std::move(plan.primary),
        [&] { return fallbackLauncher ? fallbackLauncher() : std::move(plan.fallback); },
        canFallback,
        launch);
}

Json Session::request(const Strings &args, const Ready &ready, bool closing) {
    const auto opts = parse(args);
    const bool attach = opts.action == Action::Attach;
    if (process && process->exited()) process.reset();
    require(process || (attach && !closing && !blocked), "请重新开启外设以授权 USB/IP 挂载");
    Json result;
    try {
        ensureStarted(25s);
        const auto deadline = Clock::now() + (closing ? 6s : attach ? 25s : 20s);
        process->send({{"method", "usbip"}, {"args", args}}, deadline);
        result = process->receive(ready, deadline);
    } catch (...) {
        blocked = true;
        blockedAt = Clock::now();
        process.reset();
        throw;
    }
    require(result.at("ok").get<bool>(), field(result, "error", "USB/IP 操作失败"));
    return result;
}

void Session::loopback(const Strings &cidrs, bool add, bool closing) {
    validateLoopbackCidrs(cidrs);
    if (process && process->exited()) process.reset();
    require(process || (add && !closing && !blocked), "请重新开启外设以授权 USB/IP 挂载");
    Json result;
    try {
        ensureStarted(25s);
        const auto deadline = Clock::now() + (closing ? 6s : 15s);
        process->send({{"method", "loopback"}, {"action", add ? "add" : "del"}, {"cidrs", cidrs}}, deadline);
        result = process->receive({}, deadline);
    } catch (...) {
        blocked = true;
        blockedAt = Clock::now();
        process.reset();
        throw;
    }
    require(result.at("ok").get<bool>(), field(result, "error", "回环地址配置失败"));
}

Json elevated(const Strings &args, const Ready &ready, bool closing) {
    const auto opts = parse(args);
    Strings suffix;
    // pkexec can change the working directory. Resolve an explicit relative
    // state file before re-executing, preserving spaces in the original argv.
    for (size_t i = 0; i < args.size(); ++i) {
        if (args[i] == "--state-file" || args[i].starts_with("--state-file=")) {
            if (args[i] == "--state-file") ++i;
            suffix.insert(suffix.end(), {"--state-file", utf8(opts.state)});
        } else suffix.push_back(args[i]);
    }
    if (!opts.json) suffix.push_back("--json");
    const auto user = userName();
    if (opts.user.empty() && !user.empty()) suffix.insert(suffix.end(), {"--user", user});
    const auto timeout = closing ? 6s : (opts.action == Action::Attach ? 25s : 20s);
    auto runOnce = [&](Strings command) -> Json {
        const fs::path helper = command.front();
        command.erase(command.begin());
        command.insert(command.end(), suffix.begin(), suffix.end());
        Json result;
        std::exception_ptr callbackError;
        Child child(helper, command, {}, [&](const string &line) {
            try {
                auto event = Json::parse(line, nullptr, false);
                if (!event.is_object()) return;
                if (ready && field(event, "ready", false)) ready(event.at("listenPort").get<int>());
                if (event.contains("ok")) result = std::move(event);
            } catch (...) { callbackError = std::current_exception(); }
        });
        child.closeInput();
        require(child.wait(timeout), "USB/IP 权限请求超时");
        if (callbackError) std::rethrow_exception(callbackError);
        if (!child.exitCode() && field(result, "ok", false)) return result;
        if (result.is_object() && result.contains("error")) {
            auto error = trim(field(result, "error"));
            throw std::runtime_error(error.empty() ? "USB/IP 权限请求失败" : error);
        }
        throw HelperExit(cleanStderr(child.tail()));
    };
    auto plan = sm::platform::resolveElevationPlan(executablePath());
    const bool canFallback = plan.fallbackOnMissingPolkitAgent && !plan.fallback.empty();
    return runWithElevationFallback(
        std::move(plan.primary),
        [&] { return std::move(plan.fallback); },
        canFallback,
        runOnce);
}
} // namespace sm::usbip
#endif
