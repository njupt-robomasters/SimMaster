#include "usbip.hpp"
#include "core/process.hpp"
#include "core/system.hpp"
#ifdef __linux__
#include "platform/wsl/elevation.hpp"
#include <cstdlib>
#endif

#ifndef _WIN32
#include <cerrno>
#include <fcntl.h>
#include <grp.h>
#include <pwd.h>
#include <sys/stat.h>
#include <sys/utsname.h>
#include <unistd.h>
#endif

namespace sm::usbip {
#ifndef _WIN32
namespace {
string text(const fs::path &path) {
    std::ifstream in(path);
    if (!in) return {};
    return trim(string(std::istreambuf_iterator<char>(in),{}));
}
void control(const string &file, const string &value) {
    const auto path = fs::path(vhci)/file;
    int fd = ::open(path.c_str(),O_WRONLY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0) throw std::system_error(errno,std::generic_category(),utf8(path));
    auto n = ::write(fd,value.data(),value.size());
    auto error = errno;
    ::close(fd);
    if (n < 0) throw std::system_error(error,std::generic_category(),"vhci "+file);
    require(size_t(n) == value.size(),"vhci 写入不完整");
}
string tool(const string &name) {
    return findTool(name,[](const auto &path) { return ::access(path.c_str(),X_OK) == 0; });
}
Socket reverse(const string &expected, const Ready &ready) {
    auto [host,port] = reverseEndpoint(expected,[](const string &peer, int port) {
        Udp::socket route(io(),Udp::v4());
        route.connect({asio::ip::make_address_v4(peer),uint16_t(port)});
        return route.local_endpoint().address().to_string();
    });
    Listener listener(io());
    listen(listener,port,asio::ip::make_address_v4(host));
    if (ready) ready(listener.local_endpoint().port());
    const auto deadline = Clock::now()+15s;
    while (Clock::now() < deadline) {
        auto connection = acceptUntil(listener,deadline,[] { return true; });
        auto peer = connection.remote_endpoint().address().to_string();
        if (allowedPeer(expected,peer)) return connection;
    }
    throw std::runtime_error("等待 SimMaster 反向连接超时");
}

class LinuxGuest final : public Guest {
public:
    Ports ports() override {
        auto file = fs::path(vhci)/"status";
        if (!fs::exists(file)) return {};
        auto result = parsePorts(text(file));
        require(!result.empty(),"无法读取 vhci 端口状态");
        return result;
    }
    bool present(const string &local) override {
        return validLocalId(local) && fs::exists(fs::path(sysDevices)/local);
    }
    void loadModules(const Strings &modules) override {
        for (auto &name : modules) {
            auto normalized = name;
            std::replace(normalized.begin(),normalized.end(),'-','_');
            if (fs::exists(fs::path("/sys/module")/normalized)) continue;
            auto probe = tool("modprobe");
            require(!probe.empty(),"缺少 modprobe，请安装 kmod 并加载 " + name);
            try { run(probe,{name},3s); }
            catch (const std::exception &error) {
                throw std::runtime_error("无法加载内核模块 " + name + "，请检查内核与权限。" + error.what());
            }
        }
    }
    int attach(const Options &opts, const std::set<int> &avoid, const Ready &ready) override {
        asio::io_context context;
        auto socket = opts.reverse ? reverse(opts.host,ready) : connect(context,opts.host,opts.port,5s);
        const auto imported = importSocket(socket,opts.bus);
        const auto port = freePort(ports(),imported.speed,avoid);
        require(port >= 0,"vhci-hcd 没有匹配的空闲端口");
        // vhci takes a reference to the blocking file description. Destruction
        // must close only our descriptor; shutdown would also stop the kernel.
        control("attach",to_string(port)+" "+to_string(socket.native_handle())+" "+
                         to_string(imported.device)+" "+to_string(imported.speed)+"\n");
        return port;
    }
    void detach(int port) override {
        if (fs::exists(fs::path(vhci)/"detach")) control("detach",to_string(port)+"\n");
        else {
            auto client = tool("usbip");
            require(!client.empty(),"缺少 vhci-hcd 和 usbip 卸载工具");
            run(client,{"detach","-p",to_string(port)},3s);
        }
    }
    Discovery discover(const string &local, const string &protocol) override {
        Discovery result;
        const auto root = fs::path(sysDevices)/local;
        if (!fs::is_directory(root)) return {};
        auto vid = text(root/"idVendor"), pid = text(root/"idProduct");
        if (!vid.empty() && !pid.empty()) result.vidPid = lower(vid+":"+pid);
        if (protocol == "u3v") {
            auto device = usbfsPath(text(root/"busnum"),text(root/"devnum"));
            if (!device.empty()) result.nodes.push_back(device);
        } else {
            std::vector<Node> entries;
            for (auto &entry : fs::directory_iterator(root)) {
                auto name = utf8(entry.path().filename());
                if (!name.starts_with(local+":")) continue;
                const auto dir = entry.path()/(protocol == "serial" ? "tty" : "video4linux");
                if (!fs::is_directory(dir)) continue;
                for (auto &node : fs::directory_iterator(dir)) {
                    auto index = protocol == "serial" ? name.substr(name.rfind('.')+1) : text(node.path()/"index");
                    entries.push_back({utf8(node.path().filename()),decimal(index,999)});
                }
            }
            result.nodes = sortedNodes(std::move(entries),protocol);
        }
        return result;
    }
    string access(const Strings &nodes, const string &user) override {
        // Only temporary device nodes owned by this vhci import are changed.
        // A running udev may still be processing the add event.
        auto udev = tool("udevadm");
        if (!udev.empty() && fs::exists("/run/udev/control")) run(udev,{"settle","--timeout=2"},3s);
        string hint;
        for (auto &node : nodes) {
            const auto deadline = now()+500ms;
            struct stat info{};
            while (::lstat(node.c_str(),&info)) {
                require(errno == ENOENT && now() < deadline,"USB 设备节点不存在 " + node);
                pause(20ms);
            }
            require(S_ISCHR(info.st_mode),"拒绝修改非字符设备 " + node);
            if (!::chmod(node.c_str(),0666) || (info.st_mode & 6) == 6) continue;
            require(node.starts_with("/dev/ttyACM"),"无法设置 USB 设备节点权限");
            const auto *group = ::getgrgid(info.st_gid);
            require(group && identifier(group->gr_name),"无法读取串口权限组");
            string groupName = group->gr_name;
            bool member = false;
            for (auto p = group->gr_mem; p && *p; ++p) member |= user == *p;
            auto *owner = user.empty() ? nullptr : ::getpwnam(user.c_str());
            if (!member && (!owner || owner->pw_gid != info.st_gid))
                hint = "请将当前用户加入 " + groupName + " 组并重新登录";
        }
        return hint;
    }
    void link(const string &path, const string &target) override {
        validateLink(path);
        require(validTarget(target),"USB/IP 软链目标无效");
        if (fs::is_symlink(path)) {
            const auto old = utf8(fs::read_symlink(path));
            if (old == target) return;
            require(validTarget(old) && !fs::exists(path),"软链已被其他设备使用 " + path);
            fs::remove(path);
        }
        fs::create_symlink(target,path);
    }
    bool unlink(const string &path, const string &target) override {
        validateLink(path);
        if (!fs::is_symlink(path)) return false;
        const auto actual = utf8(fs::read_symlink(path));
        return validTarget(actual) && (target.empty() || target == actual) && fs::remove(path);
    }
    void addLoopbackAlias(const string &cidr) override {
        validateLoopbackCidr(cidr);
        auto ip = tool("ip");
        require(!ip.empty(),"缺少 ip 命令，请安装 iproute2");
        run(ip,{"addr","add",cidr,"dev","lo"},5s);
    }
    void removeLoopbackAlias(const string &cidr) override {
        validateLoopbackCidr(cidr);
        auto ip = tool("ip");
        require(!ip.empty(),"缺少 ip 命令，请安装 iproute2");
        run(ip,{"addr","del",cidr,"dev","lo"},5s);
    }
};
}
#endif

Strings nativeHosts(const string &host) {
#ifdef __linux__
    struct utsname info{};
    const bool wsl = !::uname(&info) && lower(info.release).find("microsoft") != string::npos;
    if (wsl && host.empty()) {
        auto mode = tool("wslinfo");
        if (mode.empty() && fs::exists("/usr/lib/wsl/lib/wslinfo")) mode = "/usr/lib/wsl/lib/wslinfo";
        bool mirrored = false;
        if (!mode.empty()) {
            Child probe(mode,{"--networking-mode"});
            probe.closeInput();
            mirrored = probe.wait(1s) && !probe.exitCode() && lower(trim(probe.tail())) == "mirrored";
        }
        return hosts(host,true,mirrored,text("/proc/net/route"));
    }
#endif
    return hosts(host,false,false,{});
}

std::unique_ptr<Guest> nativeGuest() {
#ifdef __linux__
    return std::make_unique<LinuxGuest>();
#else
    throw std::runtime_error("USB/IP 挂载需要 Linux 或 WSL2");
#endif
}

#ifdef __linux__
namespace {
bool hasVhciModule() {
    if (fs::exists(vhci) || fs::exists("/sys/module/vhci_hcd")) return true;
    struct utsname info{};
    if (!::uname(&info)) {
        const fs::path base = fs::path("/lib/modules") / info.release;
        for (const char *file : {"modules.builtin", "modules.dep"}) {
            std::ifstream in(base / file);
            string line;
            while (std::getline(in, line)) {
                if (line.find("vhci-hcd.ko") != string::npos || line.find("vhci_hcd.ko") != string::npos)
                    return true;
            }
        }
    }
    auto probe = tool("modprobe");
    if (probe.empty()) return false;
    Child child(probe, {"-n", "vhci-hcd"});
    child.closeInput();
    return child.wait(1s) && child.exitCode() == 0;
}

bool hasNoNewPrivs() {
    std::ifstream in("/proc/self/status");
    string line;
    while (std::getline(in, line)) {
        if (line.starts_with("NoNewPrivs:")) return decimal(trim(string_view(line).substr(11)), 0) != 0;
    }
    return false;
}

bool isPolkitAgentName(string_view raw) {
    const auto low = lower(string(raw));
    if (low.empty() || low == "polkitd") return false;
    return (low.find("polkit") != string::npos && low.find("/polkitd") == string::npos) ||
           low.find("policykit") != string::npos ||
           low.find("gnome-shell") != string::npos ||
           low.find("cinnamon") != string::npos ||
           low.find("soteria") != string::npos;
}

bool hasUserPolkitAgent(uid_t uid) {
    std::error_code ec;
    for (fs::directory_iterator it("/proc", ec), end; !ec && it != end; it.increment(ec)) {
        const auto name = utf8(it->path().filename());
        if (decimal(name, -1) <= 0) continue;
        struct stat st{};
        if (::stat(it->path().c_str(), &st) != 0 || st.st_uid != uid) continue;
        if (isPolkitAgentName(text(it->path() / "comm"))) return true;
        std::ifstream cmd(it->path() / "cmdline", std::ios::binary);
        string arg0;
        if (std::getline(cmd, arg0, '\0') && isPolkitAgentName(arg0)) return true;
    }
    return false;
}
} // namespace

LinuxReadiness probeLinuxReadiness(const fs::path &executable) {
    LinuxReadiness r;
    r.vhciAvailable = hasVhciModule();
    r.isRoot = ::geteuid() == 0;
    r.wslInterop = sm::platform::wsl::tryElevationPlan(executable).has_value();
    r.noNewPrivs = hasNoNewPrivs();
    const auto hasEnv = [](const char *key) {
        const char *v = std::getenv(key);
        return v && *v;
    };
    r.graphicalSession = hasEnv("DISPLAY") || hasEnv("WAYLAND_DISPLAY");
    struct stat pkSt{};
    r.pkexecAvailable = ::stat("/usr/bin/pkexec", &pkSt) == 0 &&
                        (pkSt.st_mode & S_ISUID) != 0 &&
                        ::access("/usr/bin/pkexec", X_OK) == 0;
    if (!r.isRoot && !r.wslInterop && !r.noNewPrivs) {
        if (::access("/usr/bin/sudo", X_OK) == 0) {
            Child probe("/usr/bin/sudo", {"-n", "true"});
            probe.closeInput();
            r.passwordlessSudo = probe.wait(1s) && probe.exitCode() == 0;
        }
        if (!r.passwordlessSudo && r.pkexecAvailable && r.graphicalSession)
            r.polkitAgentRunning = hasUserPolkitAgent(::geteuid());
    }
    return r;
}
#endif
} // namespace sm::usbip
