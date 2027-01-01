#include "usbip_protocol.hpp"
#include "core/process.hpp"
#include "core/system.hpp"

#ifndef _WIN32
#include <cerrno>
#include <fcntl.h>
#include <grp.h>
#include <pwd.h>
#include <sys/stat.h>
#include <sys/utsname.h>
#include <unistd.h>
#endif
#ifdef __linux__
#include <future>
#include <poll.h>
#include <spawn.h>
#include <sys/wait.h>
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
            auto *owner = ::getpwnam(user.c_str());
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
        require(!ip.empty(),"ip command not found");
        run(ip,{"addr","add",cidr,"dev","lo"},5s);
    }
    void removeLoopbackAlias(const string &cidr) override {
        validateLoopbackCidr(cidr);
        auto ip = tool("ip");
        require(!ip.empty(),"ip command not found");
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
Strings elevationCommand() {
    const bool desktop = (std::getenv("DISPLAY") || std::getenv("WAYLAND_DISPLAY")) &&
                         ::access("/usr/bin/pkexec",X_OK) == 0;
    Strings command = desktop ? Strings{"/usr/bin/pkexec"} : Strings{"/usr/bin/sudo","-n"};
    command.insert(command.end(),{utf8(executablePath()),"usbip"});
    return command;
}

struct Pipe {
    int ends[2];
    Pipe() { require(!::pipe2(ends,O_CLOEXEC),"无法创建 USB/IP 管道"); }
    Pipe(const Pipe &) = delete;
    void close(int side) { if (ends[side] >= 0) ::close(std::exchange(ends[side],-1)); }
    ~Pipe() { close(0); close(1); }
};

void waitPipe(int fd, short events, Clock::time_point deadline) {
    pollfd descriptor{fd,events,0};
    for (;;) {
        const auto ms = std::chrono::ceil<std::chrono::milliseconds>(deadline-Clock::now()).count();
        require(ms > 0,"USB/IP 权限请求超时");
        auto n = ::poll(&descriptor,1,int(ms));
        if (n < 0 && errno == EINTR) continue;
        require(n != 0,"USB/IP 权限请求超时");
        require(n > 0 && (descriptor.revents & events),"USB/IP 授权取消或助手已退出");
        return;
    }
}
}

// One sensor worker issues requests synchronously. Both pipe ends are close-on-exec
// so launching another engine child cannot keep this session alive.
struct Session::Process {
    Pipe input, output;
    std::future<void> reaped;
    string pending;

    explicit Process(Strings command) {
        pid_t pid = -1;
        std::vector<char *> argv;
        for (auto &part : command) argv.push_back(part.data());
        argv.push_back(nullptr);
        require(!::fcntl(input.ends[1],F_SETFL,O_NONBLOCK),"无法设置 USB/IP 管道");
        posix_spawn_file_actions_t actions;
        require(!posix_spawn_file_actions_init(&actions),"无法初始化 USB/IP 助手");
        auto error = posix_spawn_file_actions_adddup2(&actions,input.ends[0],STDIN_FILENO);
        if (!error) error = posix_spawn_file_actions_adddup2(&actions,output.ends[1],STDOUT_FILENO);
        if (!error) error = posix_spawn(&pid,argv.front(),&actions,nullptr,argv.data(),environ);
        posix_spawn_file_actions_destroy(&actions);
        if (error) throw std::system_error(error,std::generic_category(),"启动 USB/IP 助手");
        input.close(0);
        output.close(1);
        // Reap even when the helper dies while idle or authorization outlasts
        // the request. No references to the engine or its pipes escape here.
        std::promise<void> done;
        reaped = done.get_future();
        std::thread([pid,done=std::move(done)]() mutable {
            while (::waitpid(pid,nullptr,0) < 0 && errno == EINTR) {}
            done.set_value();
        }).detach();
    }

    bool exited() const { return reaped.wait_for(0s) == std::future_status::ready; }
    ~Process() {
        input.close(1);
        output.close(0);
        reaped.wait_for(6s);
    }
    void send(const Json &request, Clock::time_point deadline) {
        auto bytes = request.dump()+'\n';
        require(bytes.size() <= 65536,"USB/IP 请求过长");
        size_t offset = 0;
        while (offset < bytes.size()) {
            waitPipe(input.ends[1],POLLOUT,deadline);
            auto n = ::write(input.ends[1],bytes.data()+offset,bytes.size()-offset);
            if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
            require(n > 0,"USB/IP 助手已退出");
            offset += n;
        }
    }
    Json receive(const Ready &ready, Clock::time_point deadline) {
        for (;;) {
            auto end = pending.find('\n');
            if (end == string::npos) {
                waitPipe(output.ends[0],POLLIN,deadline);
                char buffer[4096];
                auto n = ::read(output.ends[0],buffer,sizeof(buffer));
                if (n < 0 && errno == EINTR) continue;
                require(n > 0,"USB/IP 助手已退出");
                pending.append(buffer,n);
                require(pending.size() <= 65536,"USB/IP 助手回复过长");
                continue;
            }
            auto reply = Json::parse(pending.substr(0,end));
            pending.erase(0,end+1);
            if (field(reply,"ready",false)) {
                require(bool(ready),"USB/IP 反向监听事件无效");
                ready(reply.at("listenPort").get<int>());
                continue;
            }
            require(reply.at("ok").is_boolean(),"USB/IP 助手回复无效");
            return reply;
        }
    }
};

Session::Session(fs::path state, std::function<Strings()> launcher)
    : state(std::move(state)), launcher(std::move(launcher)) {}
Session::~Session() { shutdown(); }
void Session::shutdown() {
    if (!process) return;
    try { process->send({{"method","shutdown"}},Clock::now()+500ms); }
    catch (const std::exception &) { /* Closing stdin also requests cleanup. */ }
    process.reset();
}
void Session::allowRetry(Clock::time_point requestedAt) {
    if (process && process->exited()) process.reset();
    if (!blocked || requestedAt >= blockedAt) blocked = false;
}
void Session::ensureStarted(std::chrono::milliseconds authTimeout) {
    if (process) return;
    if (!state.parent_path().empty()) fs::create_directories(state.parent_path());
    auto command = launcher ? launcher() : elevationCommand();
    if (command.front() == "/usr/bin/pkexec") command.insert(command.begin()+1,"--disable-internal-agent");
    command.insert(command.end(),{"--daemon","--state-file",utf8(fs::absolute(state)),"--user",userName()});
    process = std::make_unique<Process>(std::move(command));
    // Never queue an operation behind an unanswered authorization prompt.
    auto hello = process->receive({},Clock::now()+authTimeout);
    require(field(hello,"started",false),"USB/IP 助手启动失败");
}
Json Session::request(const Strings &args, const Ready &ready, bool closing) {
    const auto opts = parse(args);
    const bool attach = opts.action == Action::Attach;
    require(process || (attach && !closing && !blocked),"请重新开启外设以授权 USB/IP 挂载");
    Json result;
    try {
        ensureStarted(25s);
        const auto deadline = Clock::now()+(closing ? 6s : attach ? 25s : 20s);
        process->send({{"method","usbip"},{"args",args}},deadline);
        result = process->receive(ready,deadline);
    } catch (...) {
        blocked = true;
        blockedAt = Clock::now();
        process.reset();
        throw;
    }
    require(result.at("ok").get<bool>(),field(result,"error","USB/IP 操作失败"));
    return result;
}
void Session::loopback(const Strings &cidrs, bool add, bool closing) {
    validateLoopbackCidrs(cidrs);
    require(process || (add && !closing && !blocked),"请重新开启外设以授权 USB/IP 挂载");
    Json result;
    try {
        ensureStarted(25s);
        const auto deadline = Clock::now()+(closing ? 6s : 15s);
        process->send({{"method","loopback"},{"action",add ? "add" : "del"},{"cidrs",cidrs}},deadline);
        result = process->receive({},deadline);
    } catch (...) {
        blocked = true;
        blockedAt = Clock::now();
        process.reset();
        throw;
    }
    require(result.at("ok").get<bool>(),field(result,"error","回环地址配置失败"));
}

Json elevated(const Strings &args, const Ready &ready, bool closing) {
    const auto opts = parse(args);
    auto command = elevationCommand();
    const fs::path helper = command.front();
    command.erase(command.begin());
    // pkexec can change the working directory. Resolve an explicit relative
    // state file before re-executing, preserving spaces in the original argv.
    for (size_t i = 0; i < args.size(); ++i) {
        if (args[i] == "--state-file" || args[i].starts_with("--state-file=")) {
            if (args[i] == "--state-file") ++i;
            command.insert(command.end(),{"--state-file",utf8(opts.state)});
        } else command.push_back(args[i]);
    }
    if (!opts.json) command.push_back("--json");
    const auto user = userName();
    if (opts.user.empty() && !user.empty()) command.insert(command.end(),{"--user",user});

    Json result;
    std::exception_ptr callbackError;
    Child child(helper,command,{},[&](const string &line) {
        try {
            auto event = Json::parse(line,nullptr,false);
            if (!event.is_object()) return;
            if (ready && field(event,"ready",false)) ready(event.at("listenPort").get<int>());
            if (event.contains("ok")) result = std::move(event);
        } catch (...) { callbackError = std::current_exception(); }
    });
    child.closeInput();
    auto timeout = closing ? 6s : (opts.action == Action::Attach ? 25s : 20s);
    require(child.wait(timeout),"USB/IP 权限请求超时");
    if (callbackError) std::rethrow_exception(callbackError);
    if (child.exitCode() || !field(result,"ok",false)) {
        auto error = trim(field(result,"error",child.tail()));
        throw std::runtime_error(error.empty() ? "USB/IP 权限请求失败" : error);
    }
    return result;
}
#endif
} // namespace sm::usbip
