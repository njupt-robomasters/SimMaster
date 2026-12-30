#include "lidar.hpp"
#include "mount.hpp"

namespace sm {
namespace {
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
#endif
}
void LidarRoute::open(const string &name, const string &requested, bool loopbackOnly) {
    if (!requested.empty()) {
        target = asio::ip::make_address_v4(requested);
        if (target.is_loopback()) return;
        require(!loopbackOnly,"Only loopback LiDAR targets are allowed");
        local = interfaceFor(target);
        return;
    }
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
}
void LidarRoute::close(Log &log) {
#ifdef _WIN32
    if (!alias.empty()) {
        try { command(distro,{"ip","addr","del",alias,"dev",interfaceName}); }
        catch (const std::exception &e) { log.write("MID360",e.what(),true); }
    }
#endif
    *this = {};
}
} // namespace sm
