#include "sensors/usbip.hpp"
#include <sstream>
#ifdef __linux__
#include "core/system.hpp"
#include <csignal>
#endif

namespace sm::usbip::tests {
namespace {
int assertions = 0;
void check(bool ok, const string &message) {
    ++assertions;
    if (!ok) throw std::runtime_error(message);
}
template<class F> void rejects(F f, const string &message) {
    try { f(); } catch (const std::exception &) { check(true,message); return; }
    check(false,message);
}

void argumentsAndRoutes() {
    const auto opts = parse({"--reverse","--port=3242","--bus","1-2","--replace","--json",
                             "--symlink","/dev/ttySIM7","--user","robot"});
    check(opts.reverse && opts.protocol == "serial" && opts.port == 3242 && opts.json,"serial options");
    for (auto &bad : std::vector<Strings>{{"--reverse"},{"--port","0"},{"--port","65536"},
             {"--port","1x"},{"--bus","1-9"},{"--bus","1-2","--bus","1-2"},
             {"--detach-ports","0,-1"},{"--detach-ports","2,3","--mount-id",string(32,'a')},
             {"--symlinks-json",R"({"1-2":["/dev/sim"],"1-3":["/dev/sim"]})"},
             {"--symlinks-json",R"({"1-3":["/dev/../bad"]})"},{"--protocol","shell"},{"--detach","-1"},
             {"--detach","0","--status"},{"--detach-bus","1-1","--replace"},
             {"--host","0.0.0.0"},{"--host","127.0.0.1; echo invalid"},{"--symlink","/dev/../file"},
             {"--host","1.2.3"},{"--host","127.1"},{"--host","127.00.0.1"},{"--host","127.0.0.1 "},
             {"--unlink","/dev/sim"},{"--unlink","/dev/x;z","--detach","1"},{"--reverse=x"},
             {"--distro","--invalid"},{"--bus","1-1","--protocol","serial"},
             {"--mount-id","bad","--detach","0"},{"--mount-id",string(32,'0'),"--status"}})
        rejects([&] { parse(bad); },"invalid option accepted: "+bad[0]);
    check(parse({"--detach","0"}).detachPorts.contains(0),"zero is a valid local port");
    std::ostringstream output;
    auto buffer = std::cout.rdbuf(output.rdbuf());
    int code = sensors::runUsbip({"--json","--port","0"});
    std::cout.rdbuf(buffer);
    const auto invalid = Json::parse(output.str());
    check(code == 1 && !invalid.at("ok").get<bool>() && !field(invalid,"error").empty(),"CLI JSON error");
    auto loop = reverseEndpoint("127.0.0.1",{});
    check(loop.first == "127.0.0.1" && loop.second == 0,"loopback ephemeral listener");
    auto nat = reverseEndpoint("172.18.0.1",[](const string &host, int port) {
        check(host == "172.18.0.1" && port == 3241,"NAT address selection");
        return "172.18.2.34";
    });
    check(nat.first == "172.18.2.34" && nat.second == 0,"reverse bind NAT interface");
    check(allowedPeer("127.0.0.1","127.2.1.1") && !allowedPeer("172.18.0.1","172.18.0.2"),"filter reverse source");
    const auto routes = "Iface Destination Gateway Flags\neth0 00000000 010012AC 0003\n";
    check(hosts("",true,false,routes) == Strings{"127.0.0.1","172.18.0.1"},"WSL NAT gateway");
    check(hosts("",true,true,routes) == Strings{"127.0.0.1"},"WSL mirrored networking");
    check(hosts("10.0.2.1",true,true,routes) == Strings{"10.0.2.1"},"explicit host");
    auto modprobe = findTool("modprobe",[](const auto &path) { return path == "/usr/sbin/modprobe"; });
    check(modprobe == "/usr/sbin/modprobe","sbin tool lookup without PATH");
    const std::u16string wide = u"\ufeff  NAME  STATE VERSION\r\n* Ubuntu 24.04   运行中  2\r\n"
                                u"  docker-desktop-data Stopped 2\r\n Legacy Running 1\r\n";
    check(parseDistros(string(reinterpret_cast<const char *>(wide.data()),wide.size()*2)) == Strings{"Ubuntu 24.04"},
          "localized UTF-16 WSL output");
    check(parseDistros("* Debian Stopped 2\r\n Docker-Desktop Running 2\r\n") == Strings{"Debian"},"UTF-8 WSL output");
    validateLoopbackCidrs({"198.51.100.50/32","198.51.100.145/32"});
    for (const auto &bad : Strings{"","198.51.100.50","198.51.100.50/24","198.51.100.50/32 ",
             "198.51.010.50/32","198.51.100/32","127.0.0.1/32","127.0.0.50/32","0.0.0.0/32",
             "224.0.0.1/32","240.0.0.1/32","255.255.255.255/32","198.51.100.50/32;id"})
        rejects([&] { validateLoopbackCidr(bad); },"invalid loopback CIDR accepted: "+bad);
    rejects([] { validateLoopbackCidrs({}); },"empty loopback CIDR list");
    rejects([] { validateLoopbackCidrs({"198.51.100.50/32","198.51.100.50/32"}); },"duplicate loopback CIDR");
    rejects([] { validateLoopbackCidrs({"198.51.100.1/32","198.51.100.2/32","198.51.100.3/32",
                                        "198.51.100.4/32","198.51.100.5/32"}); },"too many loopback CIDRs");
}

struct Wire {
    Bytes reply, sent;
    size_t cursor = 0;
    Read read = [&](std::span<uint8_t> out) {
        require(cursor+out.size() <= reply.size(),"unexpected EOF");
        std::copy_n(reply.begin()+cursor,out.size(),out.begin());
        cursor += out.size();
    };
    Write write = [&](View packet) { sent.assign(packet.begin(),packet.end()); };
    void device(char id, uint8_t speed, const Bytes &interfaces) {
        auto offset = reply.size();
        reply.resize(offset+312);
        reply[offset+256]='1'; reply[offset+257]='-'; reply[offset+258]=uint8_t(id);
        reply[offset+291]=1; reply[offset+295]=uint8_t(id-'0'); reply[offset+299]=speed;
        reply[offset+311]=uint8_t(interfaces.size());
        for (auto type : interfaces) reply.insert(reply.end(),{type,0,0,0});
    }
};
void protocol() {
    Wire list;
    list.reply = {1,17,0,5,0,0,0,0,0,0,0,2};
    list.device('1',5,{14,14});
    list.device('2',3,{2,10});
    auto devices = listDevices(list.read,list.write);
    check(devices == Devices{{camera,"uvc"},{serial,"serial"}},"list identifies CDC and UVC");
    check(list.cursor == list.reply.size() && list.sent == Bytes{1,17,128,5,0,0,0,0},"DEVLIST wire bytes");
    check(modulesFor(devices) == Strings{"vhci-hcd","cdc-acm","uvcvideo"},"only necessary modules");
    check(modulesFor({{"1-3","serial"}}) == Strings{"vhci-hcd","cdc-acm"},"multi-CDC 1-3 loads cdc-acm");
    check(modulesFor({{"1-8","serial"}}) == Strings{"vhci-hcd","cdc-acm"},"multi-CDC 1-8 loads cdc-acm");
    check(modulesFor({{camera,"uvc"},{"1-5","serial"}}) == Strings{"vhci-hcd","cdc-acm","uvcvideo"},"UVC + 1-5 loads both");
    check(modulesFor({{camera,"u3v"}}) == Strings{"vhci-hcd"},"USB3 Vision does not need uvcvideo");
    check(!evaluateLinuxReadiness({false,true,true,false,true,true,true,true}),"missing vhci_hcd blocks bridging");
    check(evaluateLinuxReadiness({true,false,false,false,false,false,false,false},false),"noAutoMount only requires vhci_hcd");
    check(evaluateLinuxReadiness({true,true,false,false,false,false,false,false}),"root ready");
    check(evaluateLinuxReadiness({true,false,true,false,false,false,false,false}),"WSL interop ready");
    check(!evaluateLinuxReadiness({true,false,false,true,true,true,true,true}),"NoNewPrivs blocks elevation");
    check(evaluateLinuxReadiness({true,false,false,false,true,false,false,false}),"passwordless sudo ready");
    check(evaluateLinuxReadiness({true,false,false,false,false,true,true,true}),"pkexec with polkit agent ready");
    check(!evaluateLinuxReadiness({true,false,false,false,false,true,true,false}),"pkexec without polkit agent not ready");
    check(!evaluateLinuxReadiness({true,false,false,false,false,true,false,true}),"pkexec without display not ready");
    list.cursor=0; list.reply[11]=65;
    rejects([&] { listDevices(list.read,list.write); },"unbounded device list");
    Wire hik;
    hik.reply = {1,17,0,5,0,0,0,0,0,0,0,1};
    hik.device('1',5,{239});
    check(listDevices(hik.read,hik.write).at(camera) == "u3v","USB3 Vision class");
    Wire wire;
    wire.reply = {1,17,0,3,0,0,0,0};
    wire.device('2',3,{});
    auto result = importDevice(serial,wire.read,wire.write);
    check(result.device == 65538 && result.speed == 3,"kernel device and speed");
    Bytes expected{1,17,128,3,0,0,0,0,'1','-','2'};
    expected.resize(40);
    check(wire.sent == expected,"IMPORT wire bytes");
    for (auto offset : {0,3,7,264,299,303,307}) {
        wire.cursor = 0;
        auto &byte = wire.reply[offset];
        const auto old = byte;
        byte = offset == 7 ? 1 : 0;
        rejects([&] { importDevice(serial,wire.read,wire.write); },"invalid IMPORT response");
        byte = old;
    }
    wire.cursor = 0; wire.reply.pop_back();
    rejects([&] { importDevice(serial,wire.read,wire.write); },"truncated IMPORT response");
}

void kernelParsing() {
    auto ports = parsePorts("hub port sta spd devid sockfd local_busid\n"
        "hs 000 004 000 00000000 0000000000000000 0-0\n"
        "hs 001 006 003 00010002 0000000000000000 3-1\n"
        "hs 002 004 000 00000000 0000000000000000 3-2\n"
        "ss 008 004 000 00000000 0000000000000000 0-0\n"
        "ss 009 004 000 00000000 0000000000000000 0-0\n");
    check(ports.size()==5 && ports.at(1).local=="3-1","kernel vhci status");
    check(freePort(ports,5,{8}) == 9 && freePort(ports,3,{0}) == 0,"avoid recently detached port");
    check(freePort(ports,3,{}) == 0 && !ports.at(2).idle(),"do not reuse before local bus reset");
    check(usbfsPath("4","17")=="/dev/bus/usb/004/017" && usbfsPath("..","3").empty(),"USB3 Vision path");
    check(linkPaths("/dev/ttySIM9",3)==Strings{"/dev/ttySIM9","/dev/ttySIM10","/dev/ttySIM11"},"numbered links");
    check(linkPaths("/dev/custom",2)==Strings{"/dev/custom0","/dev/custom1"},"unnumbered links");
    rejects([] { linkPaths("/dev/tty99999999999",2); },"link index overflow");
    check(sortedNodes({{"ttyACM9",0},{"ttyACM1",2},{"ttyACM3/../x",0}},"serial") ==
          Strings{"/dev/ttyACM9","/dev/ttyACM1"},"sort by interface");
    check(sortedNodes({{"video0",1},{"video10",0},{"video2",0}},"uvc") ==
          Strings{"/dev/video2","/dev/video10","/dev/video0"},"sort video capture index");
}

struct Fake : Guest {
    Ports table{{0,{"hs",4,0,"0","0-0"}},{1,{"hs",4,0,"0","0-0"}},{8,{"ss",4,0,"0","0-0"}}};
    Json records = Json::object(), saved = Json::object();
    std::map<string,string> links;
    std::set<string> loopbackAliases;
    Clock::time_point clock{};
    int writes = 0, detaches = 0, waiting = -1;
    bool stuck = false, missing = false, rejectLink = false, rejectSerial = false;
    bool socketClosed = false, denyDetach = false, rejectSecondAlias = false;
    std::chrono::milliseconds elapsed{};
    Clock::time_point now() const override { return clock; }
    void pause(std::chrono::milliseconds dt) override {
        clock += dt;
        if (waiting < 0) return;
        elapsed += dt;
        if (!stuck && elapsed >= 50ms) {
            table[waiting].state = 4;
            table[waiting].local = elapsed >= 75ms ? "0-0" : "3-1";
        }
    }
    Ports ports() override { return table; }
    bool present(const string &) override { return waiting >= 0 && (stuck || elapsed < 100ms); }
    void loadModules(const Strings &) override {}
    int attach(const Options &request, const std::set<int> &avoid, const Ready &ready) override {
        require(!rejectSerial || request.bus != serial,"serial unavailable");
        if (request.reverse) ready(42817);
        if (waiting >= 0) check(elapsed >= 220ms,"port replaced before sysfs and settle delay");
        int speed = serialBus(request.bus) ? 3 : 5;
        int port = freePort(table,speed,avoid);
        require(port >= 0,"no free port");
        waiting = -1;
        table[port] = {speed == 3 ? "hs" : "ss",6,speed,"00010001","3-"+to_string(port+1)};
        return port;
    }
    void detach(int port) override {
        ++detaches;
        if (denyDetach) throw std::runtime_error("detach denied");
        waiting = port;
        elapsed = 0ms;
        if (socketClosed) {
            table[port].state = 4;
            throw std::runtime_error("already disconnected");
        }
    }
    Discovery discover(const string &, const string &protocol) override {
        if (missing) return {};
        if (protocol == "uvc") return {"0c45:6366",{"/dev/video1","/dev/video3"}};
        if (protocol == "u3v") return {"2bdf:0001",{"/dev/bus/usb/003/017"}};
        return {"0483:5740",{"/dev/ttyACM0","/dev/ttyACM5"}};
    }
    string access(const Strings &, const string &) override { return {}; }
    void link(const string &path, const string &target) override {
        require(!rejectLink || links.empty(),"occupied link");
        links[path] = target;
    }
    bool unlink(const string &path, const string &target) override {
        if (!links.contains(path) || (!target.empty() && links.at(path)!=target)) return false;
        links.erase(path);
        return true;
    }
    void addLoopbackAlias(const string &cidr) override {
        require(!rejectSecondAlias || loopbackAliases.empty(),"alias add failed");
        require(loopbackAliases.insert(cidr).second,"alias already exists");
    }
    void removeLoopbackAlias(const string &cidr) override {
        require(loopbackAliases.erase(cidr) == 1,"alias missing");
    }
    Json apply(const Strings &args, Devices devices = {}) {
        auto opts = parse(args);
        if (opts.reverse) for (auto &bus : opts.buses) devices[bus]=serialBus(bus) ? "serial" : opts.protocol;
        auto result = transact(*this,opts,devices,records,[&](const Json &snapshot) { saved=snapshot; ++writes; },
            [](int port) { check(port == 42817,"reverse ready"); });
        check(saved == records,"persisted state differs from device ownership");
        return result;
    }
};
void lifecycle() {
    Fake guest;
    const Strings serialArgs{"--bus","1-2","--reverse","--symlink","/dev/ttyACM0","--replace"};
    auto first = guest.apply(serialArgs);
    check(first.at("attached").at(0).at("rhport") == 0,"attach local port zero");
    check(guest.links.size()==1 && guest.links.at("/dev/ttyACM1")=="/dev/ttyACM5","skip a real node at link path");
    int writes=guest.writes;
    auto status=guest.apply({"--status"});
    check(status["ports"]["0"]["connected"]==true && guest.writes==writes,"read-only status");
    guest.apply(serialArgs);
    check(guest.records.contains("1") && guest.detaches==1,"hot remount avoids recently freed port");
    guest.apply({"--detach-bus","1-2"});
    check(guest.records.empty() && guest.links.empty(),"detach bus cleans state and symlinks");
    guest.apply({"--bus","1-1","--symlink","/dev/simCamera"},{{camera,"uvc"}});
    check(guest.links==std::map<string,string>{{"/dev/simCamera","/dev/video1"}},"UVC uses one capture node");
    guest.table[8].local="6-9";
    const int before=guest.detaches;
    guest.apply({"--detach","8"});
    check(guest.records.empty() && guest.detaches==before && !guest.links.empty(),"foreign enumeration protected");
    Fake reused;
    reused.apply(serialArgs);
    reused.table[0].device = "00050001";
    check(reused.apply({"--status"})["ports"]["0"]["connected"]==false,"same port changed device");
    reused.apply({"--detach","0"});
    check(reused.detaches==0 && reused.records.empty(),"stale device number cannot detach new import");
    Fake replaced;
    const auto firstMount = field(replaced.apply(serialArgs)["attached"][0],"mountId");
    replaced.apply({"--detach","0"});
    const auto freshMount = field(replaced.apply(serialArgs)["attached"][0],"mountId");
    check(!firstMount.empty() && freshMount != firstMount,"distinct mount generations");
    replaced.apply({"--detach","0","--mount-id",firstMount});
    check(replaced.detaches==1 && !replaced.links.empty(),"late shutdown must leave a new import intact");
    replaced.apply({"--detach","0","--mount-id",freshMount});
    check(replaced.detaches==2 && replaced.links.empty(),"matching generation releases a mount");
    replaced.table[0] = {"hs",6,3,"00010001","3-1"};
    replaced.apply({"--detach","0","--mount-id",freshMount});
    check(replaced.detaches==2,"lost state must never authorize an automatic detach");
    Fake closing;
    closing.apply(serialArgs);
    closing.denyDetach=true;
    rejects([&] { closing.apply({"--detach","0"}); },"failed detach on a live port");
    check(!closing.records.empty() && !closing.links.empty(),"failed live detach preserves retry state");
    closing.denyDetach=false;
    closing.socketClosed=true;
    closing.apply({"--detach","0"});
    check(closing.records.empty() && closing.links.empty() && closing.elapsed>=220ms,"socket-first detach race");
    Fake invalid;
    invalid.records["01"]={{"bus",serial}};
    invalid.table[1]={"hs",6,3,"00010002","3-2"};
    rejects([&] { invalid.apply({"--detach-bus",serial}); },"non-canonical saved port");
    check(invalid.detaches==0 && invalid.writes==0,"invalid port cannot select a different device");
    Fake foreignLink;
    foreignLink.apply(serialArgs);
    foreignLink.links["/dev/ttyACM1"]="/dev/ttyACM8";
    foreignLink.apply({"--detach","0"});
    check(foreignLink.links.size()==1,"link reassigned by another device must survive");
    Fake timeout;
    timeout.apply(serialArgs);
    timeout.stuck = true;
    rejects([&] { timeout.apply(serialArgs); },"reused busy port");
    check(timeout.records.contains("0") && timeout.detaches==1,"failed teardown keeps retry state");
    Fake rollback;
    rollback.rejectLink=true;
    rejects([&] { rollback.apply({"--bus","1-2","--reverse","--symlink","/dev/sim"}); },"partial link failure");
    check(rollback.links.empty() && rollback.records.empty() && rollback.detaches==1,"undo partial symlinks");
    Fake enumeration;
    enumeration.missing=true;
    rejects([&] { enumeration.apply({"--bus","1-1","--reverse"}); },"missing node");
    check(enumeration.detaches==1 && enumeration.records.empty(),"enumeration failure rolls back");
    Fake both;
    both.rejectSerial=true;
    rejects([&] { both.apply({},{{camera,"u3v"},{serial,"serial"}}); },"second import failed");
    check(both.records.empty() && both.detaches==1,"undo previous import in multi-device request");
    Fake saveFailure;
    const auto one = parse({"--bus","1-1"});
    rejects([&] {
        transact(saveFailure,one,{{camera,"u3v"}},saveFailure.records,
                 [](const Json &) { throw std::runtime_error("store unavailable"); },{});
    },"persist failure");
    check(saveFailure.detaches==1,"recording failure must not leave a kernel import");
    Fake aliasGuest;
    applyLoopbackAliases(aliasGuest,{"198.51.100.50/32","198.51.100.145/32"},true);
    check(aliasGuest.loopbackAliases.size()==2,"add loopback alias pair");
    applyLoopbackAliases(aliasGuest,{"198.51.100.50/32","198.51.100.145/32"},false);
    check(aliasGuest.loopbackAliases.empty(),"remove loopback alias pair");
    aliasGuest.rejectSecondAlias = true;
    rejects([&] { applyLoopbackAliases(aliasGuest,{"198.51.100.50/32","198.51.100.145/32"},true); },
            "second loopback alias failed");
    check(aliasGuest.loopbackAliases.empty(),"undo first loopback alias on partial failure");
}

void multipleSerialBuses() {
    Fake guest;
    const Strings args{"--reverse","--bus","1-2","--bus","1-3","--symlinks-json",
                       R"({"1-2":["","/dev/nav"],"1-3":["/dev/aim"]})"};
    auto result = guest.apply(args);
    check(result.at("attached").size()==2 && guest.records.size()==2,"batch reverse import");
    check(guest.links.at("/dev/nav")=="/dev/ttyACM5" && guest.links.at("/dev/aim")=="/dev/ttyACM0",
          "explicit link preserves empty interface slots");
    const auto second = field(guest.records.at("1"),"mountId");
    guest.apply({"--detach-ports","1, 0","--mount-id",second+","+string(32,'a')});
    check(guest.records.contains("0") && guest.records.size()==1 && guest.links.contains("/dev/nav"),
          "batch shutdown checks each mount generation");
    guest.apply({"--detach-bus","serial"});
    check(guest.records.empty() && guest.links.empty(),"detach all serial buses");
    Fake rollback;
    rollback.rejectLink = true;
    rejects([&] { rollback.apply(args); },"second device link failure");
    check(rollback.links.empty() && rollback.records.empty() && rollback.detaches==2,"undo both bus imports");
}

#ifdef __linux__
void session() {
    std::signal(SIGPIPE,SIG_IGN); // Same disposition as the engine server.
    auto dir = fs::absolute("tmp/usbip-test")/randomToken(8)/"USB 测试";
    auto state = dir/"usbip.json";
    auto saved = [&] { return readJson(state).at("ports"); };
    auto aliases = [&] { return readJson(dir/"aliases.json"); };
    auto clean = [&] { return saved().empty() && readJson(dir/"links.json").empty() && aliases().empty(); };
    int starts = 0, callbacks = 0;
    auto launch = [&] {
        ++starts;
        return Strings{utf8(executablePath()),"--fake"};
    };
    auto ready = [&](int port) {
        ++callbacks;
        check(port == 42817,"session reverse ready");
    };
    const Strings video{"--host","127.0.0.1","--bus","1-1","--reverse","--symlink","/dev/cam"};
    const Strings serials{"--host","127.0.0.1","--bus","1-2","--bus","1-3","--reverse","--replace"};
    const Strings lidarPair{"198.51.100.50/32","198.51.100.145/32"};
    {
        Session helper(state,launch);
        rejects([&] { helper.request({"--detach","1"}); },"detach cannot ask for credentials");
        rejects([&] { helper.loopback(lidarPair,false); },"loopback del cannot ask for credentials");
        check(!starts,"no startup authorization");
        auto result = helper.request(video,ready);
        auto id = field(result.at("attached").at(0),"mountId");
        helper.loopback(lidarPair,true);
        for (const auto &invalid : std::vector<Strings>{{"--host","127.0.0.1","--bus","1-1","--state-file","other"},
                {"--user","other"},{"--status"},{"--host","10.1.1.1","--bus","1-1"},{"--detach","8"},
                {"--detach","8","--mount-id",string(32,'b')},{"--symlink","/dev/../bad"},{"--exec","bad"}})
            rejects([&] { helper.request(invalid); },"session accepted "+invalid.front());
        rejects([&] { helper.loopback({"127.0.0.1/32"},true); },"session accepted loopback subnet");
        rejects([&] { helper.loopback({"198.51.100.50/32"},true); },"session accepted duplicate loopback add");
        rejects([&] { helper.loopback({"198.51.100.99/32"},false); },"session deleted foreign loopback alias");
        check(saved().size()==1,"invalid request modified state");
        helper.request(serials,ready);
        helper.loopback(lidarPair,false);
        helper.loopback({"198.51.100.51/32"},true);
        helper.request({"--detach","8","--mount-id",id});
        helper.request(serials,ready);
        check(starts==1 && callbacks==5 && saved().size()==2,"one helper across USB/IP and loopback aliases");
        helper.shutdown();
        check(clean(),"explicit shutdown left mounts or loopback aliases");
    }
    {
        Session helper(state,launch);
        helper.loopback(lidarPair,true);
        helper.request(video,ready);
        check(starts==2,"loopback-first session reused for USB/IP");
        rejects([&] { helper.request(serials,[](int){ throw std::runtime_error("peer disconnected"); }); },
                "reverse callback failure");
        check(clean(),"EOF left mounts, links or loopback aliases");
        rejects([&] { helper.request(video,ready); },"retry after pipe failure");
        rejects([&] { helper.loopback(lidarPair,true); },"loopback retry after pipe failure");
        check(starts==2,"unexpected helper restart");
    }
    int attempts = 0;
    {
        Session helper(state,[&] {
            if (++attempts == 1) return Strings{"/bin/false"};
            return launch();
        });
        const auto queuedBeforeCancel = Clock::now();
        rejects([&] { helper.request(video,ready); },"authentication cancellation");
        rejects([&] { helper.request(serials,ready); },"automatic retry after cancellation");
        rejects([&] { helper.loopback(lidarPair,true); },"loopback retry after cancellation");
        helper.allowRetry(queuedBeforeCancel);
        rejects([&] { helper.request(serials,ready); },"queued request before cancellation must not re-prompt");
        check(attempts==1,"authorization repeated");
        helper.allowRetry();
        helper.loopback(lidarPair,true);
        helper.request(video,ready);
        check(attempts==2 && saved().size()==1,"explicit retry reused across loopback and USB/IP");
    }
    check(clean(),"destructor left mounts, links or loopback aliases");
    fs::remove_all(dir.parent_path());
}
#endif

void wsl() {
    bool announced=false;
    int calls=0;
    auto guest = makeWslGuest([&](const Strings &args, auto timeout, const Child::Output &out) {
        ++calls;
        if (args.front()=="/usr/bin/timeout") {
            check(timeout==20s && args.at(4)=="/bin/sh" && args.at(5)=="-c","bounded WSL listener");
            const int port = decimal(args.at(8));
            check(port>=49152 && port<=65535,"dynamic WSL port");
            check(args.at(10)=="2" && args.at(11)=="0" && args.at(12)=="8","WSL arguments isolated");
            out("USB_READY");
            out("USB_PORT 0");
            return string{};
        }
        check(args.at(0)=="/bin/sh" && args.at(1)=="-c","no external helper");
        if (args.at(2).find("idVendor")!=string::npos) return string("id 0483:5740\nnode ttyACM5 2\nnode ttyACM2 0");
        return string("hs 000 004 000 0 0 0-0\nss 008 004 000 0 0 0-0\n");
    });
    const auto opts = parse({"--reverse","--host","127.0.0.1","--bus","1-2"});
    int result = guest->attach(opts,{},[&](int) { announced=true; });
    check(result==0 && announced && calls==2,"WSL reverse handoff");
    check(guest->discover("3-1","serial").nodes == Strings{"/dev/ttyACM2","/dev/ttyACM5"},"WSL node discovery");
    rejects([&] { guest->link("/dev/$(bad)","/dev/ttyACM1"); },"WSL link injection");
    int snapshot=0;
    auto direct = makeWslGuest([&](const Strings &args, auto, const Child::Output &) {
        if (args.at(2).find("exec usbip --tcp-port") != string::npos) {
            check(args.at(4)=="3241" && args.at(5)=="172.18.0.1" && args.at(6)=="1-1",
                  "WSL forward arguments");
            return string{};
        }
        if (args.at(2).find("idVendor")!=string::npos) return string("id 2BDF:0001\nusb 3 14");
        if (snapshot++==0) return string("ss 008 004 000 0 0 0-0\nss 009 004 000 0 0 0-0");
        return string("ss 008 006 005 00010002 0 4-1\nss 009 006 005 00010001 0 4-2");
    });
    auto forward = parse({"--bus","1-1","--host","172.18.0.1"});
    check(direct->attach(forward,{},{})==9,"WSL forward verifies new device number");
    auto found=direct->discover("4-2","u3v");
    check(found.vidPid=="2bdf:0001" && found.nodes==Strings{"/dev/bus/usb/003/014"},"WSL GenICam node");
    std::set<int> attempted;
    auto blocked = makeWslGuest([&](const Strings &args, auto, const Child::Output &out) {
        if (args.front()=="/bin/sh") return string("hs 000 004 000 0 0 0-0");
        attempted.insert(decimal(args.at(8)));
        out("USB_BIND_FAILED");
        return string("address unavailable");
    });
    int callbacks=0;
    rejects([&] { blocked->attach(opts,{},[&](int) { ++callbacks; }); },"bounded WSL retries");
    check(callbacks==0 && attempted.size()==3,"unbound ports must never be announced");
}
}
void run() {
    argumentsAndRoutes();
    protocol();
    kernelParsing();
    lifecycle();
    multipleSerialBuses();
#ifdef __linux__
    session();
#endif
    wsl();
    std::cout << "USB/IP offline checks passed: " << assertions << '\n';
}
} // namespace sm::usbip::tests

int main([[maybe_unused]] int argc, [[maybe_unused]] char **argv) {
    try {
#ifdef __linux__
        if ((argc == 5 || argc == 7) && std::string_view(argv[1]) == "--fake") {
            sm::usbip::tests::Fake guest;
            int status = sm::usbip::serveSession(guest,argv[4],argc == 7 ? argv[6] : "");
            auto dir = sm::fs::path(argv[4]).parent_path();
            sm::writeFile(dir/"links.json",sm::Json(guest.links).dump());
            sm::writeFile(dir/"aliases.json",sm::Json(guest.loopbackAliases).dump());
            return status;
        }
#endif
        sm::usbip::tests::run();
        return 0;
    } catch (const std::exception &error) {
        std::cerr << "USB/IP offline check failed: " << error.what() << '\n';
        return 1;
    }
}
