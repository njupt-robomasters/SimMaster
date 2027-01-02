#include "lidar.hpp"
#include "mount.hpp"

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
    for (const auto &iface : hostInterfaces()) {
#ifdef _WIN32
        if (!iface.up) continue;
        net.localIps.insert(iface.address);
#else
        net.localIps.insert(iface.address);
#ifdef __linux__
        if (!iface.up || iface.loopback || iface.pointToPoint) continue;
        if (iface.mask && iface.mask != 0xffffffffu)
            net.activeSubnets.emplace_back(iface.address & iface.mask, iface.mask);
#endif
#endif
    }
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
    Udp::socket probe(io(), Udp::v4());
    probe.connect({target, 56301});
    return probe.local_endpoint().address().to_v4();
}

#ifdef _WIN32
string command(const string &distro, const Strings &args) {
    Strings words{"-d", distro, "-u", "root", "--exec"};
    words.insert(words.end(), args.begin(), args.end());
    return trim(run(wsl(), words, 5s, {{"WSL_UTF8", "1"}}));
}
Json network(const string &distro, Strings args) {
    args.insert(args.begin(), {"ip", "-j", "-4"});
    auto text = command(distro, args);
    auto start = text.find('[');
    require(start != string::npos, "Cannot query WSL network");
    return Json::parse(text.substr(start));
}
bool isWslMirrored(const string &distro) {
    try {
        return lower(command(distro, {"wslinfo", "--networking-mode"})).ends_with("mirrored");
    } catch (const std::exception &) {
        // Older WSL2 distributions may omit wslinfo; fall back to NAT route discovery.
        return false;
    }
}
#endif
} // namespace

bool usableUnicastV4(const Address &address) {
    return !address.is_unspecified() && !address.is_multicast() && (address.to_uint() >> 28) != 0xfu;
}

void LidarRoute::open(const string &name, const string &requestedTarget, const string &requestedSource,
                      const std::set<string> &paired, bool loopbackOnly, bool noAutoMount,
                      [[maybe_unused]] Mounts &mounts) {
    *this = {};
    const auto parsedTarget = requestedTarget.empty() ? loopback() : parseIpv4(requestedTarget, "Invalid LiDAR target IP");
    const auto parsedSource = requestedSource.empty() ? loopback() : parseIpv4(requestedSource, "Invalid LiDAR source IP");
    const auto net = queryHostNetwork();
    // Explicit paired LAN peer path never creates loopback aliases.
    if (!requestedTarget.empty() && !parsedTarget.is_loopback() && paired.contains(requestedTarget)) {
        require(!loopbackOnly, "Only loopback LiDAR targets are allowed");
        requiresPairing = true;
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
        if (loopbackOnly || noAutoMount || name.empty()) return;
        distro = name;
        if (isWslMirrored(name)) return;
        auto routes = network(name, {"route", "show", "default"});
        require(!routes.empty(), "No WSL route");
        auto gateway = asio::ip::make_address_v4(field(routes[0], "gateway"));
        interfaceName = field(routes[0], "dev");
        auto entries = network(name, {"addr", "show", "dev", interfaceName});
        require(!entries.empty(), "WSL adapter unavailable");
        auto &addresses = entries[0].at("addr_info");
        const auto subnet = gateway.to_uint() & 0xffffff00u;
        int prefix = 0;
        for (auto &addr : addresses) {
            if (field(addr, "family") != "inet") continue;
            auto client = asio::ip::make_address_v4(field(addr, "local"));
            if (interfaceFor(client) != gateway) continue;
            if (!prefix) {
                local = gateway;
                target = client;
                prefix = field(addr, "prefixlen", 0);
            }
            if ((client.to_uint() & 0xffffff00u) == subnet) {
                target = client;
                return;
            }
        }
        require(prefix > 0 && prefix <= 32, "No matching local WSL route");
        auto candidate = Address(subnet + (gateway.to_bytes()[3] == 2 ? 3 : 2));
        if (prefix > 24 || interfaceFor(candidate) != gateway) return;
        auto cidr = candidate.to_string() + "/" + to_string(prefix);
        command(distro, {"ip", "addr", "add", cidr, "dev", interfaceName});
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
    auto queueAlias = [&](const Address &address, const char *role) {
        if (address.is_loopback() || net.localIps.contains(address.to_uint())) return;
        if (inAnySubnet(address, net.activeSubnets))
            throw std::runtime_error(string("MID-360 virtual ") + role + " IP conflicts with an active LAN subnet");
        auto cidr = address.to_string() + "/32";
        if (std::find(needed.begin(), needed.end(), cidr) == needed.end()) needed.push_back(std::move(cidr));
    };
    queueAlias(target, "host");
    if (explicitLocal) queueAlias(local, "source");
    if (!needed.empty()) {
        require(!noAutoMount, "MID-360 virtual IP pair requires local interface addresses");
        mounts.loopbackAliases(needed, true, false);
        loopbackAliases = std::move(needed);
    }
#else
    if (!target.is_loopback() && !net.localIps.contains(target.to_uint()))
        throw std::runtime_error("MID-360 requires a paired LAN peer");
    if (explicitLocal && !local.is_loopback() && !net.localIps.contains(local.to_uint()))
        throw std::runtime_error("MID-360 virtual source IP is not assigned on a local interface");
#endif
}

void LidarRoute::close(Log &log, [[maybe_unused]] Mounts &mounts) {
#ifdef _WIN32
    if (!alias.empty()) {
        try { command(distro, {"ip", "addr", "del", alias, "dev", interfaceName}); }
        catch (const std::exception &e) { log.write("MID360", e.what(), true); }
    }
#elif defined(__linux__)
    if (!loopbackAliases.empty()) {
        try { mounts.loopbackAliases(loopbackAliases, false, true); }
        catch (const std::exception &e) { log.write("MID360", e.what(), true); }
    }
#endif
    *this = {};
}
} // namespace sm
