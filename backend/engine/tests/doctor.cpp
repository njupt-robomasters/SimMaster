#include "cli/peripheral_lidar_transport.hpp"
#ifdef _WIN32
#include "sensors/usbip_cli.hpp"
namespace sm {
fs::path wsl() { throw std::runtime_error("test must not launch WSL"); }
Strings sensors::wslDistros() { throw std::runtime_error("test must not enumerate WSL"); }
}
#endif

namespace sm::cli::peripheral::tests {
namespace {
int count = 0;
void check(bool condition, string_view label) {
    ++count;
    if (!condition) throw std::runtime_error(string(label));
}
void rejects(auto operation, string_view label) {
    try { operation(); }
    catch (const std::exception &) { check(true,label); return; }
    check(false,label);
}

void parsing() {
    check(parseHex("0xAA,0X55;1 02") == Bytes{170,85,1,2},"hex tokens");
    check(parseHex("aa550102") == Bytes{170,85,1,2},"hex stream");
    check(hexAscii(Bytes{0,65,126,255}) == "00 41 7E FF  |  .A~.","hex and ASCII");
    for (auto &bad : {"XYZ","123","0x","00 GG","AAAA 00","-1"}) rejects([&] { parseHex(bad); },"bad hex");
    for (auto &bad : std::vector<Strings>{
        {"serial","hex","-b","57601"}, {"serial","hex","--send","0xFF 000"},
        {"serial","hex","--duration","nan"}, {"serial","hex","--duration","-1"},
        {"serial","check","--send","01"}, {"serial","hex","-d","/dev/../tmp/foo"},
        {"uvc","config","--width","0"}, {"uvc","view","--format","NV12"}, {"uvc","config","--fps","60hz"},
        {"uvc","--device","/dev/video0;test"}, {"uvc","--device","/dev/video0","-d","/dev/video1"},
        {"lidar","check","--port","65536"}, {"lidar","--port","0"}, {"lidar","--host","1.2.3"},
        {"lidar","--host","224.0.0.1"}, {"hik","fix-mvs","--config","--other"},
        {"--menu","--dry-run"}, {"--wsl","-x"}, {"--wsl=--exec"}, {"install-deps","--json"},
        {"install-deps","check"}, {"hik","--redirect"}, {"--json","--json"}, {"uvc","config","--json"}, {"bogus"},
        {"lidar","--host","127.1"}, {"lidar","--host","127.00.0.1"}, {"lidar","--host","127.0.0.1 "}
    }) rejects([&] { parseRequest(bad); },"bad arguments: " + bad.front() + " " + bad.back());
    auto serial = parseRequest({"serial","hex","--send=AA55","--duration=.5","-b","921600"});
    check(serial.baud == 921600 && serial.send == Bytes{170,85} && serial.duration == .5,"serial options");
    auto lidar = parseRequest({"lidar","check","--host","127.0.0.101","--port","56010","--redirect"});
    check(lidar.redirect && lidar.port == 56010 && lidar.host == "127.0.0.101","explicit redirect");
    check(!parseRequest({"lidar"}).redirect,"read-only default");
}
void preview() {
    for (auto args : std::vector<Strings>{{}, {"wsl"}, {"install-deps"}, {"uvc"}, {"uvc","config"},
             {"uvc","view"}, {"hik"}, {"hik","fix-mvs"}, {"hik","aravis"}, {"hik","view"},
             {"serial"}, {"serial","hex"}, {"lidar","check","--redirect"}}) {
        args.insert(args.end(),{"--wsl","Ubuntu 开发","--dry-run","--json"});
        auto r = parseRequest(args);
        Report report{r,[](const Strings &,bool) -> Output { throw std::runtime_error("preview ran command"); }};
        checkEnvironment(r,report);
        if (r.scope == "install-deps") dependencies(report);
        if (r.scope == "uvc" || r.scope == "hik") camera(report);
        if (r.scope == "serial") serial(report);
        if (r.scope == "lidar") lidar(report);
        check(!report.commands.empty(),"preview must be actionable");
    }
}
void cameras() {
    auto r = parseRequest({"uvc","config","--gain","0","--exposure","20"});
    r.json = true;
    Report report{r,[](const Strings &args,bool) -> Output {
        if (args[0] == "find") return {0,"/dev/video10\n/dev/video2\n/dev/video_bad\n"};
        return {0,{}};
    }};
    camera(report);
    check(report.commands.size() == 2 && report.commands[0][2] == "/dev/video2","numeric device order");
    check(report.commands[0][3] == "--set-fmt-video=width=1440,height=1080,pixelformat=MJPG" &&
          report.commands[0][4] == "--set-parm=120","UVC format");
    check(report.commands[1].back() == "--set-ctrl=exposure_time_absolute=20,gain=0","manual gain 0");

    auto preview = parseRequest({"uvc","view","--format","yuyv"});
    preview.json = true;
    Report gst{preview,[](const Strings &args,bool live) -> Output {
        if (args.front() == "find") return {0,"/dev/video3\n"};
        if (args.back() == "ffplay") return {1,{}};
        if (live) check(args.front() == "gst-launch-1.0","fallback from ffplay");
        return {0,{}};
    }};
    camera(gst);
    check(gst.commands.at(0).at(4) == "video/x-raw,format=YUY2,width=1440,height=1080,framerate=60/1","GStreamer UVC");
    auto hik = parseRequest({"hik","aravis"});
    hik.json = true;
    Report arv{hik,[](const Strings &args,bool) -> Output {
        if (args.front() == "gst-inspect-1.0") return {1,{}};
        if (args.back() == "DISPLAY") return {0,":0"};
        if (args.back() == "GST_PLUGIN_FEATURE_RANK") return {0,"existing:42,"};
        return {0,{}};
    }};
    camera(arv);
    check(arv.commands.at(0) == Strings{"env","GST_PLUGIN_FEATURE_RANK=existing:42,gtkglsink:NONE,glimagesink:NONE,xvimagesink:NONE",
          "GDK_BACKEND=x11","arv-viewer-0.8"},"Aravis software rendering in WSLg");
    string path = "/tmp/海康 相机/it's $(value).ini";
    auto cfg = parseRequest({"hik","fix-mvs","--config",path});
    cfg.json = true;
    Report mvs{cfg,[&](const Strings &args,bool) -> Output {
        if (args[0] == "test") return {1,{}};
        check(args.back() == path && args.at(2).find(path) == string::npos,"config stays a separate argument");
        return {0,{}};
    }};
    camera(mvs);
    int attempts = 0;
    Report denied{cfg,[&](const Strings &args,bool live) -> Output {
        if (args[0] == "test") return {1,{}};
        ++attempts;
        check(args[0] == "/bin/sh" && !live,"no elevation on custom paths");
        return {73,{}};
    }};
    rejects([&] { camera(denied); },"custom MVS path reports permission failure");
    check(attempts == 1,"custom path does not retry with sudo");
    auto standard = parseRequest({"hik","fix-mvs"});
    standard.json = true;
    Report protectedConfig{standard,[&](const Strings &args,bool live) -> Output {
        if (args[0] == "test") return {1,{}};
        if (args.back() == "sudo") return {0,{}};
        if (args[0] == "/bin/sh") return {73,{}};
        check(args[0] == "sudo" && live && args.back() == mvsConfig,"default-only MVS write permission");
        return {0,{}};
    }};
    camera(protectedConfig);
    auto alias = parseRequest({"serial","check","-d","/dev/ttySIM"});
    Report wrong{alias,[](const Strings &,bool) -> Output { return {0,"/dev/null\n"}; }};
    rejects([&] { serial(wrong); },"reject non-ACM link");
    auto hex = parseRequest({"serial","hex"});
    Report links{hex,[](const Strings &args,bool) -> Output {
        if (args.front() == "find" && args[4] == "-name") return {0,"/dev/ttyACM0\n/dev/ttyACM2\n"};
        if (args.front() == "find") return {0,"/dev/ttySIM\n/dev/unused\n"};
        return {0,"/dev/ttyACM2\n"};
    }};
    check(deviceNodes(links,"ttyACM").front()=="/dev/ttyACM2","prefer fixed alias to arbitrary kernel order");
}

void serialTerminal() {
    Request request = parseRequest({"serial","hex","--send","aa 55"});
    request.json = true;
    Report report{request,{}};
    Strings sent;
    Strings lines{"GG",":stats","00ff",":q"};
    size_t line = 0;
    SerialConnection link{
        [&](View frame){ sent.push_back(hexAscii(frame)); },
        [](std::span<uint8_t> buffer){ buffer[0] = 65; return 1u; },
        [&]{ return line >= 5; },
        [&]() -> std::optional<string> { return lines.at(line++); }
    };
    runTerminal(report,link);
    check(line == 4 && sent == Strings{"AA 55  |  .U","00 FF  |  .."},"initial send, reject malformed input, resume, quit");
    check(report.messages.back() == "RX 4 帧 / 4 B，TX 2 帧 / 4 B","terminal byte and frame counts");
    check(std::count(report.messages.begin(),report.messages.end(),"RX 2 帧 / 2 B，TX 1 帧 / 2 B") == 1,"interactive stats");
    link.read = [](std::span<uint8_t>) -> size_t { throw std::runtime_error("disconnected"); };
    rejects([&]{ runTerminal(report,link); },"disconnect closes terminal");
    check(report.messages.back()=="RX 0 帧 / 0 B，TX 1 帧 / 2 B","disconnect preserves counts");
}

void wslSelection() {
    Strings names{"Ubuntu 开发", "Debian"};
    auto r = parseRequest({"--json"});
    Report report{r,{}};
    check(!selectWsl(r,report,{}) && r.distro.empty(),"no usable guest for optional summary");
    check(selectWsl(r,report,names) && r.distro == names.front(),"inspect first WSL2 guest");
    check(report.details["distro"] == names.front(),"show which guest was inspected");
    r = parseRequest({"--wsl","Debian","--json"});
    check(selectWsl(r,report,names) && r.distro == "Debian","explicit override wins");
    r = parseRequest({"wsl","--json"});
    check(!selectWsl(r,report,names) && r.distro.empty(),"listing never starts a guest");
    r = parseRequest({"install-deps"});
    rejects([&]{ selectWsl(r,report,names); },"no ambiguous write target");
    r = parseRequest({"--wsl","Ubuntu 开发","--dry-run","--json"});
    checkEnvironment(r,report);
    const auto planned = [&](const string &tool) {
        return std::any_of(report.commands.begin(),report.commands.end(),[&](const auto &args) {
            return args.size() > 4 && args[0] == "wsl.exe" && args[2] == "Ubuntu 开发" && args[4] == tool;
        });
    };
    check(planned("dpkg-query") && planned("id") && planned("uname") && planned("/bin/sh"),
          "summary inspects both user environment and kernel support");

#ifdef __linux__
    // Verify doctor wsl accurately detects missing vhci_hcd, mismatched usbip, and missing elevation.
    {
        auto req = parseRequest({"wsl","--json"});
        Report okWsl{req,[](const Strings &args,bool) -> Output {
            if (args[0] == "uname") return {0,"6.6.87.2-microsoft-standard-WSL2\n"};
            if (args[0] == "/bin/sh" && args.size() > 4) return {0,""}; // tools/modules/usbip ok
            if (args[0] == "/bin/sh") return {0,"wsl-interop\n"};
            return {0,""};
        }};
        checkEnvironment(req,okWsl);
        check(okWsl.details.at("elevation").at("ready").get<bool>() &&
              okWsl.details.at("elevation").at("method") == "wsl-interop","doctor wsl accepts wsl-interop");
        check(okWsl.details.at("usbipCliReady").get<bool>(),"doctor wsl records usbip CLI readiness");
    }
    {
        auto req = parseRequest({"wsl","--json"});
        Report badUsbip{req,[](const Strings &args,bool) -> Output {
            if (args[0] == "uname") return {0,"6.6.87.2-microsoft-standard-WSL2\n"};
            if (args[0] == "/bin/sh" && args.size() > 4) return {0,"usbip\n"};
            return {0,"sudo-nopasswd\n"};
        }};
        rejects([&] { checkEnvironment(req,badUsbip); },"doctor wsl rejects kernel-mismatched usbip");
        check(!badUsbip.details.at("usbipCliReady").get<bool>(),"doctor wsl marks usbipCliReady false");
    }
    {
        auto req = parseRequest({"wsl","--json"});
        Report noAgent{req,[](const Strings &args,bool) -> Output {
            if (args[0] == "uname") return {0,"6.6.87.2-microsoft-standard-WSL2\n"};
            if (args[0] == "/bin/sh" && args.size() > 4) return {0,""};
            return {0,"missing:polkit-agent\n"};
        }};
        rejects([&] { checkEnvironment(req,noAgent); },"doctor wsl rejects missing polkit agent / sudo -n");
        check(!noAgent.details.at("elevation").at("ready").get<bool>(),"doctor wsl marks elevation unready");
    }
#endif
}

void dependenciesAndAccess() {
    auto r = parseRequest({"install-deps"});
    r.json = true;
    Report install{r,[](const Strings &args,bool) -> Output {
        if (args[0] == "dpkg-query") return {1,"ffmpeg\tinstalled\nv4l-utils:amd64\tinstalled\nusbutils\tconfig-files\n"};
        if (args[0] == "id") {
            if (args[1] == "-un") return {0,"engine\n"};
            if (args[1] == "-u") return {0,"1001\n"};
            return {0,"engine video\n"};
        }
        if (args[0] == "test") return {1,{}};
        return {0,{}};
    }};
    dependencies(install);
    check(install.commands.size() == 3,"only install missing packages and join missing groups");
    auto &packages = install.commands.at(1);
    check(std::find(packages.begin(),packages.end(),"ffmpeg") == packages.end(),"skip installed ffmpeg");
    check(std::find(packages.begin(),packages.end(),"v4l-utils") == packages.end(),"skip installed arch-qualified package");
    check(std::find(packages.begin(),packages.end(),"usbutils") != packages.end(),"residual config is not installed");
    check(install.commands.back() == Strings{"sudo","usermod","-aG","dialout","--","engine"},"preserve existing groups");

    auto ports = parseRequest({"serial","check","--json"});
    Report denied{ports,[](const Strings &args,bool) -> Output {
        if (args.front() == "find" && args.back() == "-print") return {0,"/dev/ttyACM1\n"};
        if (args.front() == "/bin/sh") return {1,{}};
        return {0,{}};
    }};
    rejects([&] { serial(denied); },"serial permissions");
    check(denied.details.at("denied") == Strings{"/dev/ttyACM1"},"report denied ports");
}

void protocol() {
    using namespace mid;
    const Bytes validation{'1','2','3','4','5','6','7','8','9'};
    check(livox_wire::crc16(validation) == 0x29b1 && livox_wire::checksum(validation) == 0xcbf43926,"CRC test vectors");
    auto find = command(1,0,0,{},0);
    check(find.size() == 24 && decode(find,0,0).has_value() && !decode(find,1,1),"discovery request");
    Bytes identity(24);
    identity[1]=9;
    std::memcpy(&identity[2],"SIM360_0001",11);
    identity[18]=127; identity[21]=101;
    store<uint16_t>(&identity[22],56100);
    auto ack = command(1,0,1,identity);
    auto found = discovery(ack);
    check(found && found->serial=="SIM360_0001" && found->control.address().to_string()=="127.0.0.101" &&
          found->control.port()==56100,"discovery identity");
    std::vector<Device> devices{*found,{"SIM360_0002",{Address(0x7f000066),56100}}};
    check(selectDevice(devices,false).serial == found->serial,"allow read-only multi-device discovery");
    rejects([&] { selectDevice(devices,true); },"require explicit host to redirect one of several devices");
    check(sameSubnet(loopback(),Address(0x7f000065)) && !sameSubnet(loopback(),Address(0x7f000165)),"host /24 matching");
    auto args = wslDatagramCommand({},Channel::command,{loopback(),0},found->control);
    check(args.back()=="UDP4:127.0.0.101:56100,bind=127.0.0.1","WSL unicast target");
    args = wslDatagramCommand({},Channel::command,{Address::any(),0},{Address::broadcast(),56000});
    check(args.back()=="UDP4-DATAGRAM:255.255.255.255:56000,broadcast,bind=0.0.0.0","WSL broadcast discovery");
    args = wslDatagramCommand({},Channel::command,{loopback(),56000},{found->control.address(),56000});
    check(args.back()=="UDP4:127.0.0.101:56000,bind=127.0.0.1:56000,reuseaddr","WSL unicast discovery source port");
    args = wslDatagramCommand({},Channel::command,{Address::any(),56000},{Address::broadcast(),56000});
    check(args.back()=="UDP4-DATAGRAM:255.255.255.255:56000,broadcast,bind=0.0.0.0:56000,reuseaddr","WSL broadcast discovery source port");
    args = wslDatagramCommand({},Channel::stream,{loopback(),56301},{Address(0x7f000065),56300});
    check(args.at(args.size()-2)=="UDP4-RECV:56301,bind=127.0.0.1,rcvbuf=2097152,range=127.0.0.101/32,sourceport=56300",
          "WSL stream address and sender filter");
    for (auto offset : {0,1,2,4,8,10,11,18,20,24,38,47}) {
        auto invalid = ack;
        invalid[offset] ^= 1;
        check(!discovery(invalid),"reject invalid header, payload or CRC");
    }
    check(!discovery(View(ack).first(23)),"short header");
    auto request = query(2);
    check(request.size() == 32 && request[24] == 2 && request[28] == 6 && request[30] == 7,"read both destinations");
    Route original{{{loopback(),56301},56300},{{loopback(),56401},56400}};
    Route temporary{{{loopback(),40123},56300},{{loopback(),40234},56400}};
    auto update = redirect(3,original);
    check(update.size()==52 && update[24]==2 && update[28]==6 && update[40]==7,"set only destination keys");
    Bytes result{0,2,0};
    result.insert(result.end(),update.begin()+28,update.end());
    auto routes = command(2,0x101,1,result);
    auto saved = route(routes,2);
    check(saved && saved->points.destination == original.points.destination && saved->imu.source == 56400,"current destinations");
    check(!route(routes,3),"wrong sequence");
    result[15] = 6;
    check(!route(command(2,0x101,1,result),2),"duplicate destination key");
    auto success = command(3,0x100,1,Bytes{0,0,0});
    check(applied(success,3) && !applied(success,2) && !applied(command(3,0x100,1,Bytes{3}),3),"accepted vs rejected changes");
    for (int failure : {0,1,2,3}) {
        std::vector<int> ports;
        auto work = [&] {
            sampleRedirected(original,temporary,[&](const Route &current){
                ports.push_back(current.points.destination.port());
                if ((failure == 1 && ports.size()==1) || (failure == 3 && ports.size()==2))
                    throw std::runtime_error("lost acknowledgment");
            },[&]{ if (failure == 2) throw std::runtime_error("interrupted"); });
        };
        if (failure) rejects(work,"propagate stream or restoration failure"); else work();
        check(ports == std::vector<int>{40123,56301},"always attempt to restore original destination");
    }
}

void streams() {
    using namespace mid;
    auto packet = [](uint8_t type, uint8_t frame) {
        Bytes bytes(36+(type == 1 ? 14 : type == 2 ? 8 : 24));
        store<uint16_t>(&bytes[1],uint16_t(bytes.size()));
        bytes[5]=1; bytes[9]=frame; bytes[10]=type;
        store<uint32_t>(&bytes[24],livox_wire::checksum(View(bytes).subspan(28)));
        return bytes;
    };
    auto one = packet(1,255), two = packet(2,0), imu = packet(0,0);
    Counts points, motion;
    points.take(one,true); points.take(one,true); points.take(two,true);
    check(points.valid==3 && points.points==3 && points.frames==2,"frame wrap and point count");
    motion.take(imu,false);
    auto broken = imu;
    broken.back() ^= 1;
    motion.take(broken,false); motion.take(one,false); motion.take(View(imu).first(35),false);
    check(motion.valid==1 && motion.packets==4 && motion.crcOk==2,"distinguish CRC, format and valid IMU samples");
    Framer frames(true);
    frames.add(View(one).first(3));
    check(frames.next().empty(),"split packet header");
    frames.add(View(one).subspan(3));
    frames.add(two);
    check(std::ranges::equal(frames.next(),one) && std::ranges::equal(frames.next(),two),"coalesced WSL samples");
    Framer commands(false);
    auto queryPacket = query(9);
    commands.add(queryPacket);
    check(std::ranges::equal(commands.next(),queryPacket),"WSL command framing");
    Bytes noisy{0x11, 0x22, 0x33};
    noisy.insert(noisy.end(), queryPacket.begin(), queryPacket.end());
    commands.add(noisy);
    check(std::ranges::equal(commands.next(),queryPacket),"WSL command SOF resync past noise");
    commands.add(Bytes{0,0,0,0});
    rejects([&] { commands.next(); },"invalid WSL length");

    // Stream Framer guards: reject bad version byte, bad data type / length alignment, and buffer overflow.
    Framer badStream(true);
    Bytes wrongVer = one;
    wrongVer[0] = 1;
    badStream.add(wrongVer);
    rejects([&] { badStream.next(); },"stream framer rejects invalid protocol version");
    Framer badAlign(true);
    Bytes misaligned(36 + 10, 0);
    store<uint16_t>(&misaligned[1], uint16_t(misaligned.size()));
    misaligned[10] = 1; // type 1 requires (size-36)%14 == 0
    badAlign.add(misaligned);
    rejects([&] { badAlign.next(); },"stream framer rejects misaligned type-1 length");
    Framer overflow(true);
    rejects([&] { overflow.add(Bytes(300 * 1024, 0)); },"framer rejects unbounded buffer growth");
}
void lidarDiscoveryTransport() {
#ifdef __linux__
    using namespace mid;
    auto makeAck = [](uint32_t seq, string_view sn, Address ip, uint16_t ctrlPort) {
        Bytes identity(24, 0);
        identity[1] = 9;
        std::memcpy(&identity[2], sn.data(), std::min<size_t>(sn.size(), 15));
        auto octets = ip.to_bytes();
        std::copy(octets.begin(), octets.end(), identity.begin() + 18);
        store<uint16_t>(&identity[22], ctrlPort);
        return command(seq, 0, 1, identity);
    };
    const Address targetIp(0x7f000065); // 127.0.0.101
    const Address otherIp(0x7f000066);  // 127.0.0.102
    auto runMockCase = [&](bool exclusiveBind) {
        asio::io_context ctx;
        Udp::socket target(ctx), other(ctx);
        uint16_t port = 0;
        for (int attempt = 0; attempt < 8; ++attempt) {
            asio::error_code ec;
            target = Udp::socket(ctx, Udp::v4());
            if (!exclusiveBind) target.set_option(asio::socket_base::reuse_address(true));
            target.set_option(asio::socket_base::broadcast(true));
            target.bind({targetIp, 0}, ec);
            if (ec) throw std::system_error(ec);
            port = target.local_endpoint().port();
            other = Udp::socket(ctx, Udp::v4());
            other.set_option(asio::socket_base::reuse_address(true));
            other.set_option(asio::socket_base::broadcast(true));
            other.bind({otherIp, port}, ec);
            if (!ec) break;
            target.close(); other.close(); port = 0;
        }
        check(port != 0, "allocate loopback mock MID-360 port");
        target.non_blocking(true);
        other.non_blocking(true);

        std::atomic<bool> done{false}, droppedEphemeral{false}, sawValidSourcePort{false};
        std::jthread responder([&](std::stop_token) {
            std::array<uint8_t, 512> buf{};
            while (!done.load()) {
                Udp::endpoint from;
                asio::error_code ec;
                auto n = target.receive_from(asio::buffer(buf), from, 0, ec);
                if (ec) { std::this_thread::sleep_for(2ms); continue; }
                auto req = decode(View(buf.data(), n), 0, 0);
                if (!req || req->id != 0 || !req->payload.empty()) continue;
                if (from.port() != port) { droppedEphemeral = true; continue; }
                sawValidSourcePort = true;
                // Emit an unrelated device broadcast first to prove --host filters strictly.
                auto decoy = makeAck(req->sequence, "OTHER_0002", otherIp, 56100);
                other.send_to(asio::buffer(decoy), {Address::broadcast(), port}, 0, ec);
                // Reply with a broadcast ACK to 255.255.255.255:<port>, matching physical MID-360.
                auto ack = makeAck(req->sequence, "REAL360_0001", targetIp, 56100);
                target.send_to(asio::buffer(ack), {Address::broadcast(), port}, 0, ec);
            }
        });

        Request req = parseRequest({"lidar", "check", "--host", targetIp.to_string(), "--port", to_string(port)});
        Report report{req, {}};
        Network net{};
        auto devices = discoverDevices(report, net, [] { return false; });
        done = true;
        responder.join();
        check(sawValidSourcePort && !droppedEphemeral, "doctor lidar sends discovery from source port <port>");
        check(devices.size() == 1 && devices.front().serial == "REAL360_0001" &&
              devices.front().control == Endpoint{targetIp, 56100},
              exclusiveBind ? "doctor lidar receives broadcast ACK via 255.255.255.255 fallback"
                            : "doctor lidar receives broadcast ACK for unicast --host and filters other devices");
    };
    runMockCase(false);
    runMockCase(true);
#endif
}
} // namespace
} // namespace sm::cli::peripheral::tests

int main() {
    using namespace sm::cli::peripheral::tests;
    try {
        parsing(); preview(); cameras(); serialTerminal(); wslSelection(); dependenciesAndAccess(); protocol(); streams(); lidarDiscoveryTransport();
        std::cout << "doctor checks: " << count << '\n';
        return 0;
    } catch (const std::exception &error) {
        std::cerr << "doctor test " << count << " failed: " << error.what() << '\n';
        return 1;
    }
}
