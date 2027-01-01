#include "lidar.hpp"
#include "mount.hpp"
#ifdef _WIN32
#include <winsock2.h>
#include <windows.h>
#include <iphlpapi.h>
#else
#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <unistd.h>
#endif

namespace sm {
namespace {
struct HostNetwork {
    std::set<uint32_t> localIps;
#ifdef __linux__
    std::vector<std::pair<uint32_t, uint32_t>> activeSubnets;
#endif
};
HostNetwork queryHostNetwork() {
    HostNetwork net;
#ifdef _WIN32
    ULONG size = 16384;
    for (;;) {
        Bytes data(size);
        auto first = reinterpret_cast<IP_ADAPTER_ADDRESSES *>(data.data());
        auto status = GetAdaptersAddresses(AF_INET, GAA_FLAG_SKIP_DNS_SERVER | GAA_FLAG_SKIP_MULTICAST, nullptr, first, &size);
        if (status == ERROR_BUFFER_OVERFLOW) continue;
        if (status != NO_ERROR) break;
        for (auto a = first; a; a = a->Next) {
            if (a->OperStatus != IfOperStatusUp) continue;
            for (auto u = a->FirstUnicastAddress; u; u = u->Next) {
                if (!u->Address.lpSockaddr || u->Address.lpSockaddr->sa_family != AF_INET) continue;
                net.localIps.insert(ntohl(reinterpret_cast<const sockaddr_in *>(u->Address.lpSockaddr)->sin_addr.s_addr));
            }
        }
        break;
    }
#else
    ifaddrs *list = nullptr;
    if (!getifaddrs(&list)) {
        for (auto a = list; a; a = a->ifa_next) {
            if (!a->ifa_addr || a->ifa_addr->sa_family != AF_INET) continue;
            const auto host = ntohl(reinterpret_cast<const sockaddr_in *>(a->ifa_addr)->sin_addr.s_addr);
            net.localIps.insert(host);
#ifdef __linux__
            if (!(a->ifa_flags & IFF_UP) || (a->ifa_flags & IFF_LOOPBACK) || (a->ifa_flags & IFF_POINTOPOINT)) continue;
            if (!a->ifa_netmask || a->ifa_netmask->sa_family != AF_INET) continue;
            const auto mask = ntohl(reinterpret_cast<const sockaddr_in *>(a->ifa_netmask)->sin_addr.s_addr);
            if (mask && mask != 0xffffffffu) net.activeSubnets.emplace_back(host & mask, mask);
#endif
        }
        freeifaddrs(list);
    }
#endif
    return net;
}
#ifdef __linux__
bool inAnySubnet(const Address &address, const std::vector<std::pair<uint32_t, uint32_t>> &subnets) {
    const auto value = address.to_uint();
    for (auto [network, mask] : subnets)
        if ((value & mask) == network) return true;
    return false;
}
#endif
Address interfaceFor(Address target) {
    Udp::socket probe(io(),Udp::v4());
    probe.connect({target,56301});
    return probe.local_endpoint().address().to_v4();
}
#ifdef _WIN32
string command(const string &distro, const Strings &args) {
    Strings words{"-d",distro,"-u","root","--exec"};
    words.insert(words.end(),args.begin(),args.end());
    return trim(run(wsl(),words,5s,{{"WSL_UTF8","1"}}));
}
Json network(const string &distro, Strings args) {
    args.insert(args.begin(),{"ip","-j","-4"});
    auto text = command(distro,args);
    auto start = text.find('[');
    require(start!=string::npos,"Cannot query WSL network");
    return Json::parse(text.substr(start));
}
#elif defined(__linux__)
fs::path ipTool() {
    for (auto candidate : {"/usr/sbin/ip", "/sbin/ip", "/usr/bin/ip", "/bin/ip"})
        if (fs::is_regular_file(candidate)) return candidate;
    throw std::runtime_error("ip command not found");
}
void linuxLoopbackAliases(const Strings &cidrs, bool add, bool closing) {
    if (cidrs.empty()) return;
    auto ip = ipTool();
    fs::path executable = ip;
    Strings command;
    bool usingPkexec = false;
    if (cidrs.size() == 1) {
        command = {"addr", add ? "add" : "del", cidrs[0], "dev", "lo"};
    } else {
        executable = "/bin/sh";
        const char *script = add
            ? "set -e; ipbin=\"$1\"; shift; added=\"\"; "
              "cleanup() { for a in $added; do \"$ipbin\" addr del \"$a\" dev lo >/dev/null 2>&1 || true; done; }; "
              "trap cleanup EXIT; for c in \"$@\"; do \"$ipbin\" addr add \"$c\" dev lo; added=\"$added $c\"; done; trap - EXIT"
            : "ipbin=\"$1\"; shift; rc=0; for c in \"$@\"; do \"$ipbin\" addr del \"$c\" dev lo || rc=1; done; exit $rc";
        command = {"-c", script, "simmaster-ip", utf8(ip)};
        command.insert(command.end(), cidrs.begin(), cidrs.end());
    }
    if (geteuid() != 0) {
        command.insert(command.begin(), utf8(executable));
        if (fs::exists("/usr/bin/pkexec") && (std::getenv("DISPLAY") || std::getenv("WAYLAND_DISPLAY"))) {
            executable = "/usr/bin/pkexec";
            usingPkexec = true;
        } else {
            executable = "/usr/bin/sudo";
            command.insert(command.begin(), "-n");
        }
    }
    const auto timeout = usingPkexec && !closing ? 25s : (closing ? 10s : 8s);
    run(executable, command, timeout);
}
#endif
}
bool usableUnicastV4(const Address &address) {
    return !address.is_unspecified() && !address.is_multicast() && (address.to_uint() >> 28) != 0xfu;
}
bool localIpv4(const Address &address) {
    return address.is_loopback() || queryHostNetwork().localIps.contains(address.to_uint());
}
void LidarRoute::open(const string &name, const string &requestedTarget, const string &requestedSource,
                      const std::set<string> &paired, bool loopbackOnly, bool noAutoMount) {
    *this = {};
    asio::error_code ec;
    Address parsedTarget = loopback();
    Address parsedSource = loopback();
    if (!requestedTarget.empty()) {
        parsedTarget = asio::ip::make_address_v4(requestedTarget, ec);
        require(!ec && usableUnicastV4(parsedTarget), "Invalid LiDAR target IP");
    }
    if (!requestedSource.empty()) {
        parsedSource = asio::ip::make_address_v4(requestedSource, ec);
        require(!ec && usableUnicastV4(parsedSource), "Invalid LiDAR source IP");
    }
    const auto net = queryHostNetwork();
    // Explicit paired LAN peer path never creates loopback aliases.
    if (!requestedTarget.empty() && !parsedTarget.is_loopback() && paired.contains(requestedTarget)) {
        require(!loopbackOnly, "Only loopback LiDAR targets are allowed");
        target = parsedTarget;
        if (!requestedSource.empty()) {
            require(parsedSource.is_loopback() || net.localIps.contains(parsedSource.to_uint()),
                    "Cannot bind non-local source IP for paired LAN peer");
            local = parsedSource;
            explicitLocal = true;
        } else {
            local = interfaceFor(target);
        }
        return;
    }
    // Default auto-detect / loopback path when both fields are empty.
    if (requestedTarget.empty() && requestedSource.empty()) {
#ifdef _WIN32
        if (loopbackOnly || name.empty()) return;
        distro = name;
        if (command(name,{"wslinfo","--networking-mode"}).ends_with("mirrored")) return;
        auto routes = network(name,{"route","show","default"});
        require(!routes.empty(),"No WSL route");
        auto gateway = asio::ip::make_address_v4(field(routes[0],"gateway"));
        interfaceName = field(routes[0],"dev");
        auto entries = network(name,{"addr","show","dev",interfaceName});
        require(!entries.empty(),"WSL adapter unavailable");
        auto &addresses = entries[0].at("addr_info");
        const auto subnet = gateway.to_uint() & 0xffffff00u;
        int prefix = 0;
        for (auto &addr : addresses) {
            if (field(addr,"family") != "inet") continue;
            auto client = asio::ip::make_address_v4(field(addr,"local"));
            if (interfaceFor(client) != gateway) continue;
            if (!prefix) { local = gateway; target = client; prefix = field(addr,"prefixlen",0); }
            if ((client.to_uint() & 0xffffff00u)==subnet) { target = client; return; }
        }
        require(prefix>0 && prefix<=32,"No matching local WSL route");
        auto candidate = Address(subnet+(gateway.to_bytes()[3] == 2 ? 3 : 2));
        if (prefix>24 || interfaceFor(candidate)!=gateway) return;
        auto cidr = candidate.to_string()+"/"+to_string(prefix);
        command(distro,{"ip","addr","add",cidr,"dev",interfaceName});
        alias = cidr;
        target = candidate;
#endif
        return;
    }
    target = requestedTarget.empty() ? loopback() : parsedTarget;
    if (!requestedSource.empty()) {
        local = parsedSource;
        explicitLocal = true;
    }
    // A lone non-loopback target host without a matching source IP is only allowed if already local on this host.
    if (!target.is_loopback() && !explicitLocal) {
        if (!net.localIps.contains(target.to_uint()))
            throw std::runtime_error("MID-360 requires a paired LAN peer");
        require(!loopbackOnly, "Only loopback LiDAR targets are allowed");
        local = interfaceFor(target);
        return;
    }
    if (target.is_loopback() && (!explicitLocal || local.is_loopback())) return;
    require(!loopbackOnly, "Only loopback LiDAR targets are allowed");
#ifdef __linux__
    Strings needed;
    auto queueAlias = [&](const Address &address) {
        if (address.is_loopback() || net.localIps.contains(address.to_uint())) return;
        auto cidr = address.to_string() + "/32";
        if (std::find(needed.begin(), needed.end(), cidr) == needed.end()) needed.push_back(std::move(cidr));
    };
    if (!target.is_loopback() && !net.localIps.contains(target.to_uint())) {
        if (inAnySubnet(target, net.activeSubnets))
            throw std::runtime_error("MID-360 virtual host IP conflicts with an active LAN subnet");
        queueAlias(target);
    }
    if (explicitLocal) queueAlias(local);
    if (!needed.empty()) {
        require(!noAutoMount, "MID-360 virtual IP pair requires local interface addresses");
        linuxLoopbackAliases(needed, true, false);
        loopbackAliases = std::move(needed);
    }
#else
    if (!target.is_loopback() && !net.localIps.contains(target.to_uint()))
        throw std::runtime_error("MID-360 requires a paired LAN peer");
    if (explicitLocal && !local.is_loopback() && !net.localIps.contains(local.to_uint()))
        throw std::runtime_error("MID-360 virtual source IP is not assigned on a local interface");
#endif
}
void LidarRoute::close(Log &log) {
#ifdef _WIN32
    if (!alias.empty()) {
        try { command(distro,{"ip","addr","del",alias,"dev",interfaceName}); }
        catch (const std::exception &e) { log.write("MID360",e.what(),true); }
    }
#elif defined(__linux__)
    if (!loopbackAliases.empty()) {
        try { linuxLoopbackAliases(loopbackAliases, false, true); }
        catch (const std::exception &e) { log.write("MID360",e.what(),true); }
    }
#endif
    *this = {};
}
} // namespace sm
