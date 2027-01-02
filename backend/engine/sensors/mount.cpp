#include "mount.hpp"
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
    auto ready = [server](int port) {
        require(server != nullptr,"Unexpected USB/IP reverse listener");
        server->serve(connectTo(port,3s));
    };
#ifdef __linux__
    if (interactive()) return session.request(args,ready,closing);
#endif
    args.insert(args.end(),{"--state-file",utf8(opts.data/"usbip.json")});
#ifdef _WIN32
    args.insert(args.end(),{"--distro",distro});
#endif
    return usbip::execute(args,ready,closing);
}
void Mounts::applyEntry(const Json &entry, const string &distro) {
    const auto bus = field(entry,"bus");
    require(bus == usbip::camera || usbip::serialBus(bus),"Invalid USB/IP bus in helper reply");
    auto &mount = mounts.at(bus.back()-'0');
    mount = {distro,entry.at("rhport").get<int>(),entry.at("mountId").get<string>(),entry.at("nodes").get<Strings>()};
    for (auto &item : entry.at("symlinks")) {
        for (auto &node : mount.nodes)
            if (field(item,"target") == node) node = field(item,"link");
    }
    if (field(entry,"protocol") == "uvc" && !entry.at("symlinks").empty()) mount.nodes.resize(1);
    require(!mount.nodes.empty(),"USB/IP device has no kernel nodes");
}
void Mounts::attach(UsbServer &server, const string &distro, int bus, const string &protocol, const string &link) {
    if (opts.loopbackOnly || opts.noAutoMount) return;
    Strings args{"--host","127.0.0.1","--port",to_string(server.port()),"--bus","1-"+to_string(bus),"--replace"};
#ifdef _WIN32
    args.insert(args.end(),{"--reverse","--protocol",protocol});
#endif
    if (!link.empty() && protocol != "u3v") args.insert(args.end(),{"--symlink",link});
    auto result = helper(distro,std::move(args),&server);
    applyEntry(result.at("attached").at(0),distro);
}
void Mounts::attachSerial(UsbServer &server, const string &distro, const std::vector<SerialSpec> &specs) {
    if (opts.loopbackOnly || opts.noAutoMount || specs.empty()) return;
    Strings args{"--host","127.0.0.1","--port",to_string(server.port()),"--replace"};
    Json links = Json::object();
    for (auto &spec : specs) {
        auto bus = "1-"+to_string(spec.bus);
        args.insert(args.end(),{"--bus",bus});
        links[bus] = spec.symlinks;
    }
#ifdef _WIN32
    args.insert(args.end(),{"--reverse","--protocol","serial"});
#endif
    args.insert(args.end(),{"--symlinks-json",links.dump()});
    auto result = helper(distro,std::move(args),&server);
    for (auto &entry : result.at("attached")) applyEntry(entry,distro);
    require(result.at("attached").size() == specs.size(),"Incomplete USB/IP serial mount");
}
void Mounts::detach(int bus, bool closing) { detachMany({bus},closing); }
void Mounts::detachMany(const std::vector<int> &buses, bool closing) {
    std::map<string,std::vector<Mount *>> byDistro;
    for (int bus : buses) {
        auto &mount = mounts.at(bus);
        if (mount.port >= 0) byDistro[mount.distro].push_back(&mount);
    }
    for (auto &[distro, entries] : byDistro) {
        string ports, ids;
        for (auto *entry : entries) {
            if (!ports.empty()) { ports += ','; ids += ','; }
            ports += to_string(entry->port);
            ids += entry->id;
        }
        try {
            helper(distro,{"--detach-ports",ports,"--mount-id",ids},nullptr,closing);
            for (auto *entry : entries) *entry = {};
        } catch (const std::exception &error) {
            log.write("USB",error.what(),true);
            for (auto *entry : entries) *entry = {};
        }
    }
}
void Mounts::allowRetry([[maybe_unused]] Clock::time_point requestedAt) {
#ifdef __linux__
    session.allowRetry(requestedAt);
#endif
}
#ifdef __linux__
void Mounts::loopbackAliases(const Strings &cidrs, bool add, bool closing) {
    if (cidrs.empty()) return;
    if (interactive()) {
        session.loopback(cidrs,add,closing);
        return;
    }
    if (geteuid() == 0) {
        usbip::applyLoopbackAliases(*usbip::nativeGuest(),cidrs,add);
        return;
    }
    throw std::runtime_error("MID-360 virtual IP pair requires local interface addresses");
}
#endif
void Mounts::close() {
    detachMany({1,2,3,4,5,6,7,8},true);
#ifdef __linux__
    session.shutdown();
#endif
}
Mounts::~Mounts() { close(); }
} // namespace sm
