#include "peripheral.hpp"
#include "core/process.hpp"
#include "core/system.hpp"
#include <cstdlib>
#ifdef _WIN32
#include "sensors/usbip_cli.hpp"
#include <io.h>
#else
#include <sys/wait.h>
#include <unistd.h>
#endif

namespace sm::cli::peripheral {
namespace {
const Strings packages{
    "v4l-utils", "ffmpeg", "gstreamer1.0-plugins-base", "gstreamer1.0-plugins-good",
    "gstreamer1.0-plugins-bad", "gstreamer1.0-gtk3", "gstreamer1.0-tools", "usbutils"
};
#ifndef _WIN32
fs::path executable(const string &name) {
    if (name.starts_with('/')) return pathOf(name);
    const char *path = std::getenv("PATH");
    for (const auto &dir : split(path ? path : "/usr/local/bin:/usr/bin:/bin",':')) {
        if (dir.empty()) continue;
        const auto file = pathOf(dir) / name;
        if (::access(file.c_str(),X_OK) == 0 && fs::is_regular_file(file)) return file;
    }
    return {};
}

Output invoke(const Strings &args, bool live) {
    auto file = executable(args.front());
    if (file.empty() || !fs::is_regular_file(file)) return {127, "未找到 " + args.front()};
    if (!live) {
        Child child(file, Strings(args.begin()+1,args.end()));
        child.closeInput();
        if (!child.wait(12s)) throw std::runtime_error(args.front() + " 超时");
        return {child.exitCode(),child.tail()};
    }
    std::vector<char *> argv;
    for (auto &word : args) argv.push_back(const_cast<char *>(word.c_str()));
    argv.push_back(nullptr);
    const auto pid = ::fork();
    if (pid < 0) throw std::runtime_error("无法启动 " + args.front());
    if (pid == 0) {
        long limit = ::sysconf(_SC_OPEN_MAX);
        if (limit < 0 || limit > 4096) limit = 4096;
        for (int fd = STDERR_FILENO + 1; fd < limit; ++fd) ::close(fd);
        ::execv(file.c_str(), argv.data());
        ::_exit(127);
    }
    int status;
    while (::waitpid(pid,&status,0) < 0) {
        if (errno != EINTR) throw std::runtime_error("等待进程失败");
    }
    return {WIFEXITED(status) ? WEXITSTATUS(status) : 128+WTERMSIG(status),{}};
}
#endif

Strings missingPackages(Report &report) {
    Strings query{"dpkg-query","-W",R"(-f=${binary:Package}\t${db:Status-Status}\n)"};
    query.insert(query.end(),packages.begin(),packages.end());
    if (report.request.preview) {
        report.show(query);
        return packages;
    }
    if (!hasTool(report,"dpkg-query")) {
        report.note("未找到 dpkg-query，请用发行版的软件包管理器检查调试工具。");
        return packages;
    }
    std::set<string> installed;
    for (auto &line : split(report.probe(query).text,'\n')) {
        auto parts = split(line,'\t');
        if (parts.size() == 2 && trim(parts[1]) == "installed")
            installed.insert(parts[0].substr(0,parts[0].find(':')));
    }
    Strings missing;
    for (auto &package : packages) if (!installed.contains(package)) missing.push_back(package);
    return missing;
}

constexpr auto probeElevationScript = R"sh(PATH=/usr/sbin:/usr/bin:/sbin:/bin
if [ "$(id -u)" = 0 ]; then echo root; exit 0; fi
if grep -qi microsoft /proc/version 2>/dev/null && [ -n "${WSL_INTEROP:-}" ] && [ -S "${WSL_INTEROP}" ] && [ -n "${WSL_DISTRO_NAME:-}" ]; then
  if command -v wsl.exe >/dev/null 2>&1 || [ -x /mnt/c/Windows/System32/wsl.exe ] || [ -x "/mnt/c/Program Files/WSL/wsl.exe" ]; then
    echo wsl-interop; exit 0
  fi
fi
if grep -q '^NoNewPrivs:[[:space:]]*1$' /proc/self/status 2>/dev/null; then
  echo blocked:no-new-privs; exit 0
fi
if command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
  echo sudo-nopasswd; exit 0
fi
if [ -x /usr/bin/pkexec ] && [ -u /usr/bin/pkexec ] && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; }; then
  uid=$(id -u)
  for p in /proc/[0-9]*; do
    [ "$(stat -c %u "$p" 2>/dev/null || echo -1)" = "$uid" ] || continue
    cmd=$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null || cat "$p/comm" 2>/dev/null || true)
    case "$cmd" in
      *polkitd*) ;;
      *polkit*|*policykit*|*gnome-shell*|*cinnamon*|*soteria*) echo pkexec; exit 0 ;;
    esac
  done
  echo missing:polkit-agent; exit 0
fi
echo missing:elevation
)sh";

constexpr auto probeUsbIpScript = R"sh(PATH=/usr/sbin:/usr/bin:/sbin:/bin
for t do command -v "$t" >/dev/null 2>&1 || echo "$t"; done
[ -d /sys/devices/platform/vhci_hcd.0 ] || [ -d /sys/module/vhci_hcd ] || modprobe -n vhci-hcd >/dev/null 2>&1 || modprobe -n vhci_hcd >/dev/null 2>&1 || echo vhci_hcd
for m in cdc_acm uvcvideo; do
  [ -d "/sys/module/$m" ] || modprobe -n "$m" >/dev/null 2>&1 || echo "$m"
done
(command -v usbip >/dev/null 2>&1 && usbip version >/dev/null 2>&1) || echo usbip
)sh";

bool checkElevation(Report &report, bool required) {
    const Strings command{"/bin/sh", "-c", probeElevationScript, "doctor"};
    if (report.request.preview) {
        report.show(command);
        return true;
    }
    auto result = report.probe(command);
    const string status = result ? trim(result.text) : "missing:elevation";
    const bool ready = status == "root" || status == "wsl-interop" || status == "sudo-nopasswd" || status == "pkexec";
    report.details["elevation"] = {{"ready", ready}, {"method", status}};
    if (ready) {
        report.note("Linux 提权通道已就绪（" + status + "）");
        return true;
    }
    string reason = "未检测到 WSL interop、免密 sudo 或运行中的 Polkit 授权代理";
    if (status == "blocked:no-new-privs") reason = "进程处于 NoNewPrivs 受限沙箱，无法提权";
    else if (status == "missing:polkit-agent") reason = "未检测到运行中的 Polkit 图形授权代理且无免密 sudo";
    const string guidance = "提权通道未就绪：" + reason + "，请启动 polkit 代理（如 lxpolkit）或配置免密 sudo";
    if (required) throw std::runtime_error(guidance);
    report.note(guidance);
    return false;
}

void linuxEnvironment(Report &report) {
    const bool install = report.request.scope == "install-deps";
    const bool preview = report.request.preview;
    auto missing = missingPackages(report);
    string user = "$USER", missingGroups;
    bool root = false;
    if (!preview) {
        auto name = report.probe({"id","-un"});
        if (!name) throw std::runtime_error("无法获取当前用户名");
        user = trim(name.text);
        root = trim(report.probe({"id","-u"}).text) == "0";
        if (root) {
            auto sudoUser = report.probe({"printenv","SUDO_USER"});
            if (sudoUser && !trim(sudoUser.text).empty()) user = trim(sudoUser.text);
        }
        if (user.empty() || user.starts_with('-')) throw std::runtime_error("当前用户名无效");
        auto result = report.probe({"id","-nG","--",user});
        if (!result) throw std::runtime_error("无法获取用户组");
        auto groups = split(trim(result.text),' ');
        report.details["groups"] = groups;
        report.details["user"] = user;
        if (user != "root") {
            for (auto group : {"dialout","video"})
                if (std::find(groups.begin(),groups.end(),group) == groups.end()) {
                    if (!missingGroups.empty()) missingGroups += ',';
                    missingGroups += group;
                }
        }
        report.details["missingPackages"] = missing;
        report.details["missingGroups"] = missingGroups;
        report.note(missing.empty() ? "调试包已就绪" : "缺少调试包 " + shellWords(missing));
        report.note(missingGroups.empty() ? "用户组已就绪" : "待加入用户组 " + missingGroups);
    } else {
        report.show({"id","-nG"});
        missingGroups = "dialout,video";
        if (install) report.note("仅安装缺失的软件包、追加缺少的用户组，检测到 MVS 时再配置引导页。");
    }

    auto admin = [&](Strings command) {
        if (!root) command.insert(command.begin(),"sudo");
        report.run(command,true);
    };
    if (install && !missing.empty()) {
        if (!preview && !hasTool(report,"apt-get"))
            throw std::runtime_error("请用发行版的软件包管理器安装缺失的调试包");
        admin({"apt-get","update"});
        Strings apt{"apt-get","install","-y"};
        apt.insert(apt.end(),missing.begin(),missing.end());
        admin(apt);
    }
    if (install && !missingGroups.empty()) {
        admin({"usermod","-aG",missingGroups,"--",user});
        if (!preview) report.note("请重新登录使用户组生效。");
    }
    if (preview) {
        report.show({"test","-f",mvsLauncher});
        report.show({"sh","-c","command -v arv-viewer-0.8 || command -v arv-viewer"});
        if (install) fixMvs(report);
        return;
    }
    checkMvs(report);
    if (install && report.details.value("mvs",false)) fixMvs(report);
    if (!install && report.request.distro.empty()) {
        auto usbip = report.probe({"/bin/sh", "-c", probeUsbIpScript, "doctor"});
        if (usbip) {
            Strings usbipMissing;
            for (auto &line : split(trim(usbip.text), '\n')) {
                auto item = trim(line);
                if (!item.empty()) usbipMissing.push_back(std::move(item));
            }
            report.details["usbipMissing"] = usbipMissing;
            report.details["vhciReady"] = std::find(usbipMissing.begin(), usbipMissing.end(), "vhci_hcd") == usbipMissing.end();
            report.details["usbipCliReady"] = std::find(usbipMissing.begin(), usbipMissing.end(), "usbip") == usbipMissing.end();
            if (usbipMissing.empty()) report.note("USB/IP 内核模块与工具链已就绪");
            else report.note("缺少 USB/IP 内核模块或内核匹配的 usbip：" + shellWords(usbipMissing));
        }
        checkElevation(report, false);
    }
    if (!install && (!missing.empty() || !missingGroups.empty()))
        report.note("可运行 SimMaster.Engine doctor install-deps 安装缺失的调试包并配置用户组。");
}

void wslTools(Report &report) {
    const Strings command{"/bin/sh", "-c", probeUsbIpScript,
        "doctor", "systemd-socket-activate", "sh", "timeout", "od", "awk"};
    auto out = report.run({"uname", "-r"});
    if (report.request.preview) {
        report.show(command);
        if (report.request.distro.empty()) checkElevation(report, true);
        return;
    }
    auto release = lower(out.text);
    // Windows already selected a v2 distribution. Its custom kernel may omit the usual suffix.
    if (report.request.distro.empty() && release.find("microsoft-standard") == string::npos &&
        release.find("wsl2") == string::npos)
        throw std::runtime_error("当前系统未识别为 WSL2");
    auto tools = report.probe(command);
    if (!tools) throw std::runtime_error("无法检查 WSL2 挂载工具");
    Strings missing;
    for (auto &line : split(trim(tools.text), '\n')) {
        auto item = trim(line);
        if (!item.empty()) missing.push_back(std::move(item));
    }
    report.details["missing"] = missing;
    report.details["usbipCliReady"] = std::find(missing.begin(), missing.end(), "usbip") == missing.end();
    if (!missing.empty()) {
        string hint = "WSL2 缺少挂载工具、内核模块或内核匹配的 usbip：" + shellWords(missing);
        if (std::find(missing.begin(), missing.end(), "usbip") != missing.end())
            hint += "（请安装与当前内核匹配的 linux-tools / usbip）";
        throw std::runtime_error(hint);
    }
    if (report.request.distro.empty()) checkElevation(report, true);
    report.note("WSL2 挂载工具、内核模块与提权环境已就绪");
}
} // namespace

bool terminal() {
#ifdef _WIN32
    return _isatty(_fileno(stdin)) && _isatty(_fileno(stdout));
#else
    return ::isatty(STDIN_FILENO) && ::isatty(STDOUT_FILENO);
#endif
}

string shellWords(const Strings &args) {
    string out;
    for (const auto &word : args) {
        if (!out.empty()) out += " ";
        if (!word.empty() && word.find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.,:/=+@%-") == string::npos) {
            out += word;
            continue;
        }
        out += '\'';
        for (char c : word) {
            if (c == '\'') {
#ifdef _WIN32
                out += "''"; // PowerShell
#else
                out += "'\\''";
#endif
            }
            else out += c;
        }
        out += '\'';
    }
    return out;
}
Runner systemRunner(const Request &request) {
#ifdef _WIN32
    return [&request](const Strings &args, bool live) { return invokeWsl(request.distro,args,live); };
#else
    (void)request;
    return invoke;
#endif
}
bool hasTool(Report &report, const string &tool) {
    return bool(report.probe({"/bin/sh","-c","command -v \"$1\"","doctor",tool}));
}
bool canAccess(Report &report, const string &path) {
    return bool(report.probe({"/bin/sh","-c","[ -c \"$1\" ] && [ -r \"$1\" ] && [ -w \"$1\" ]","doctor",path}));
}
Strings deviceNodes(Report &report, const string &prefix) {
    auto matches = [&](const string &path) {
        if (!path.starts_with("/dev/"+prefix)) return false;
        auto number = path.substr(prefix.size()+5);
        return !number.empty() && number.find_first_not_of("0123456789") == string::npos;
    };
    if (!report.request.device.empty()) {
        if (!report.request.preview) {
            auto target = report.probe({"readlink","-f","--",report.request.device});
            if (!target || !matches(trim(target.text)))
                throw std::runtime_error("请选择 /dev/" + prefix + "* 或对应的固定软链");
        }
        return {report.request.device};
    }
    if (report.request.preview) return {"/dev/" + prefix + "0"};
    auto out = report.probe({"find","/dev","-maxdepth","1","-name",prefix+"*","-type","c","-print"});
    if (!out) throw std::runtime_error("无法枚举 /dev/" + prefix + "*");
    Strings nodes;
    for (auto &path : split(out.text,'\n')) {
        if (matches(path)) nodes.push_back(path);
    }
    std::sort(nodes.begin(),nodes.end(),[](auto &a, auto &b){
        return a.size() == b.size() ? a < b : a.size() < b.size();
    });
    if (nodes.empty()) throw std::runtime_error("未发现 /dev/" + prefix + "*，请先在「算法外设」中开启对应设备");
    // Prefer a stable CDC link over the first kernel node, which may belong to
    // unrelated hardware. Only open the resolved, enumerated ttyACM node.
    if (report.request.action == "hex") {
        auto links = report.probe({"find","/dev","-maxdepth","1","-type","l","-lname","*ttyACM*","-print"});
        if (!links) throw std::runtime_error("无法枚举串口软链");
        auto paths = split(links.text,'\n');
        std::sort(paths.begin(),paths.end());
        for (const auto &link : paths) {
            if (!link.starts_with("/dev/") || link.find('/',5) != string::npos) continue;
            auto target = report.probe({"readlink","-f","--",link});
            if (!target) continue;
            auto found = std::find(nodes.begin(),nodes.end(),trim(target.text));
            if (found == nodes.end()) continue;
            std::iter_swap(nodes.begin(),found);
            break;
        }
    }
    return nodes;
}

// A summary checks one distribution. Listing must not wake guests, and a write
// request must never silently choose between multiple installations.
bool selectWsl(Request &r, Report &report, const Strings &names) {
    report.details["distros"] = names;
    if (r.distro.empty() && (r.scope == "wsl" || r.scope == "summary")) {
        report.note(names.empty() ? "未发现 WSL2 发行版" : "WSL2 " + shellWords(names));
        if (r.scope == "wsl" && names.empty()) throw std::runtime_error("请安装 WSL2 发行版");
        if (r.scope == "wsl" || names.empty()) return false;
        r.distro = names.front();
        report.note("本次检查 " + r.distro + "，可用 --wsl 指定其他发行版。");
    }
    if (r.distro.empty() && names.size() == 1) r.distro = names.front();
    if (std::find(names.begin(),names.end(),r.distro) == names.end())
        throw std::runtime_error("请用 --wsl 指定可用的 WSL2 发行版 " + shellWords(names));
    report.details["distro"] = r.distro;
    return true;
}

void checkEnvironment(Request &r, Report &report) {
    report.details["platform"] = osName;
    const bool summary = r.scope == "summary", wslCheck = r.scope == "wsl";
#ifdef _WIN32
    if (!r.preview) {
        if (!selectWsl(r,report,sensors::wslDistros())) return;
    } else if (r.distro.empty() && (wslCheck || summary)) {
        report.show({"wsl.exe","--list","--verbose"});
        if (summary) report.note("检查首个可用 WSL2 发行版的调试包、用户组与挂载环境。");
        return;
    }
#else
    if (!r.preview && !r.distro.empty()) throw std::invalid_argument("--wsl 仅用于 Windows，Linux 请直接执行检查");
#ifdef __APPLE__
    if ((!r.preview || (summary && r.distro.empty())) && r.scope != "lidar") {
        if (!summary) throw std::runtime_error("此项检查需要 Linux 或 WSL2");
        report.note("macOS 支持 MID-360 诊断。USB/IP 外设需要 Linux 或 WSL2。");
        return;
    }
#endif
#endif
    if (summary) linuxEnvironment(report);
    if (wslCheck || (summary && !r.distro.empty())) wslTools(report);
}
void dependencies(Report &report) { linuxEnvironment(report); }
} // namespace sm::cli::peripheral
