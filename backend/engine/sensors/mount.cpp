#include "mount.hpp"
#ifdef _WIN32
#include <windows.h>
#else
#include <unistd.h>
#endif

namespace sm {
#ifdef _WIN32
fs::path wsl() {
    wchar_t path[MAX_PATH];
    auto size = GetSystemDirectoryW(path,MAX_PATH);
    require(size && size<MAX_PATH,"Windows system directory missing");
    return fs::path(path)/"wsl.exe";
}
namespace {
string linuxPath(const fs::path &file) {
    auto path = utf8(fs::absolute(file));
    require(path.size() >= 3 && path[1] == ':',"WSL requires a local drive");
    std::replace(path.begin(),path.end(),'\\','/');
    return "/mnt/"+lower(path.substr(0,1))+path.substr(2);
}
}
#endif
Strings Mounts::distros() {
    Strings result;
#ifdef _WIN32
    if (opts.loopbackOnly || opts.noAutoMount || !fs::is_regular_file(wsl())) return result;
    auto text = run(wsl(),{"--list","--verbose"},5s,{{"WSL_UTF8","1"}});
    if (text.find('\0') != string::npos) {
        std::wstring wide(text.size()/2,L'\0');
        std::memcpy(wide.data(),text.data(),wide.size()*2);
        text = utf8(wide);
    }
    for (auto &line : split(text,'\n')) {
        auto value = trim(line);
        if (value.starts_with('*')) value = trim(value.substr(1));
        auto end = value.find_last_of(" \t");
        if (end == string::npos || value.substr(end+1) != "2") continue;
        auto entry = trim(value.substr(0,end));
        auto name = trim(entry.substr(0,entry.find_last_of(" \t")));
        if (!name.empty() && !lower(name).starts_with("docker-desktop")) result.push_back(name);
    }
#endif
    return result;
}
bool Mounts::hold(const string &distro, bool enabled) {
#ifdef _WIN32
    if (!enabled) keepAlive.reset();
    else if (!opts.loopbackOnly && !opts.noAutoMount && (!keepAlive || !keepAlive->running())) {
        keepAlive = std::make_unique<Child>(wsl(),Strings{"-d",distro,"--exec","/bin/cat"});
        return true;
    }
#endif
    return false;
}
bool Mounts::interactive() const {
#if defined(_WIN32) || defined(__APPLE__)
    return false;
#else
    return !opts.loopbackOnly && !opts.noAutoMount && geteuid() != 0;
#endif
}
Json Mounts::helper(const string &distro, Strings args, UsbServer *server, bool closing) {
    auto script = opts.root/"runtime"/"scripts"/"usbip_attach.py";
    auto state = opts.data/"usbip.json";
    require(fs::is_regular_file(script),"USB/IP helper missing");
    bool usingPkexec = false;
#ifdef _WIN32
    auto executable = wsl();
    Strings command{"-d",distro,"-u","root","--exec","/usr/bin/python3","-B","-u",linuxPath(script),"--state-file",linuxPath(state)};
#else
    fs::path executable = "/usr/bin/python3";
    Strings command{"-B","-u",utf8(script),"--state-file",utf8(state),"--user",userName()};
    if (geteuid()) {
        command.insert(command.begin(),utf8(executable));
        if (fs::exists("/usr/bin/pkexec") && (std::getenv("DISPLAY") || std::getenv("WAYLAND_DISPLAY"))) {
            executable = "/usr/bin/pkexec";
            usingPkexec = true;
        } else {
            executable = "/usr/bin/sudo";
            command.insert(command.begin(),"-n");
        }
    }
#endif
    command.insert(command.end(),args.begin(),args.end());
    command.push_back("--json");
    Json result;
    std::exception_ptr failure;
    Child helper(executable,command,{{"WSL_UTF8","1"}},[&](const string &line){
        try {
            auto message = Json::parse(line,nullptr,false);
            if (!message.is_object()) return;
            if (server && field(message,"ready",false)) {
                auto port = message.at("listenPort").get<int>();
                server->serve(connectTo(port,3s));
            } else if (message.contains("ok")) result = std::move(message);
        } catch (...) { failure = std::current_exception(); }
    });
    helper.closeInput();
    const auto timeout = server ? (usingPkexec ? 25s : 20s) : (usingPkexec && !closing ? 20s : 6s);
    if (!helper.wait(timeout)) throw std::runtime_error("USB/IP helper timeout");
    if (failure) std::rethrow_exception(failure);
    if (helper.exitCode() || !field(result,"ok",false)) {
        auto detail = trim(field(result,"error",helper.tail()));
        throw std::runtime_error(detail.empty() ? "USB/IP helper failed" : detail);
    }
    return result;
}
void Mounts::attach(UsbServer &server, const string &distro, int bus, const string &protocol, const string &link) {
    if (opts.loopbackOnly || opts.noAutoMount) return;
    Strings args{"--host","127.0.0.1","--port",to_string(server.port()),"--bus","1-"+to_string(bus),"--replace"};
#ifdef _WIN32
    args.insert(args.end(),{"--reverse","--protocol",protocol});
#endif
    if (!link.empty() && protocol != "u3v") args.insert(args.end(),{"--symlink",link});
    auto result = helper(distro,args,&server);
    auto &entry = result.at("attached").at(0);
    Mount &mount = mounts[bus];
    mount = {distro,entry.at("rhport").get<int>(),{}};
    for (auto &item : entry.at("symlinks")) mount.nodes.push_back(field(item,"link"));
    if (mount.nodes.empty()) mount.nodes = entry.at("nodes").get<Strings>();
    require(!mount.nodes.empty(),"USB/IP device has no kernel nodes");
}
void Mounts::detach(int bus, bool closing) {
    auto &mount = mounts[bus];
    if (mount.port < 0) return;
    try { helper(mount.distro,{"--detach",to_string(mount.port)},nullptr,closing); }
    catch (const std::exception &error) { log.write("USB",error.what(),true); }
    mount = {};
}
Mounts::~Mounts() { detach(1,true); detach(2,true); }
} // namespace sm
