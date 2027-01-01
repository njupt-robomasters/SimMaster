#include "mount.hpp"
#include "usbip.hpp"
#ifndef _WIN32
#include <unistd.h>
#endif

namespace sm {
Strings Mounts::distros() {
#ifdef _WIN32
    if (!opts.loopbackOnly && !opts.noAutoMount) return sensors::wslDistros();
#endif
    return {};
}
bool Mounts::hold([[maybe_unused]] const string &distro, [[maybe_unused]] bool enabled) {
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
#ifdef __linux__
    return !opts.loopbackOnly && !opts.noAutoMount && geteuid() != 0;
#else
    return false;
#endif
}
Json Mounts::helper([[maybe_unused]] const string &distro, Strings args, UsbServer *server, bool closing) {
    args.insert(args.end(),{"--state-file",utf8(opts.data/"usbip.json")});
#ifdef _WIN32
    args.insert(args.end(),{"--distro",distro});
#endif
    return usbip::execute(args,[server](int port) {
        require(server != nullptr,"Unexpected USB/IP reverse listener");
        server->serve(connectTo(port,3s));
    },closing);
}
void Mounts::attach(UsbServer &server, const string &distro, int bus, const string &protocol, const string &link) {
    if (opts.loopbackOnly || opts.noAutoMount) return;
    Strings args{"--host","127.0.0.1","--port",to_string(server.port()),"--bus","1-"+to_string(bus),"--replace"};
#ifdef _WIN32
    args.insert(args.end(),{"--reverse","--protocol",protocol});
#endif
    if (!link.empty() && protocol != "u3v") args.insert(args.end(),{"--symlink",link});
    auto result = helper(distro,std::move(args),&server);
    auto &entry = result.at("attached").at(0);
    Mount &mount = mounts[bus];
    mount = {distro,entry.at("rhport").get<int>(),entry.at("mountId").get<string>(),entry.at("nodes").get<Strings>()};
    for (auto &item : entry.at("symlinks")) {
        for (auto &node : mount.nodes)
            if (field(item,"target") == node) node = field(item,"link");
    }
    if (protocol == "uvc" && !entry.at("symlinks").empty()) mount.nodes.resize(1);
    require(!mount.nodes.empty(),"USB/IP device has no kernel nodes");
}
void Mounts::detach(int bus, bool closing) {
    auto &mount = mounts[bus];
    if (mount.port < 0) return;
    try { helper(mount.distro,{"--detach",to_string(mount.port),"--mount-id",mount.id},nullptr,closing); }
    catch (const std::exception &error) { log.write("USB",error.what(),true); }
    mount = {};
}
Mounts::~Mounts() { detach(1,true); detach(2,true); }
} // namespace sm
