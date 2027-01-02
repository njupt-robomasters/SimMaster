#include "peripheral_lidar_transport.hpp"
#include "peripheral_signals.hpp"
#include <iomanip>
#include <random>
#include <sstream>

namespace sm::cli::peripheral {
namespace mid {
namespace {
Network network(Report &report) {
    Network result;
#ifndef __APPLE__
    auto lines = [&](const Strings &args) {
        auto out = report.probe(args);
        if (out) {
            auto data = Json::parse(out.text,nullptr,false);
            if (data.is_array()) return data;
        }
        return Json::array();
    };
    for (auto &dev : lines({"ip","-j","-4","addr","show"})) {
        for (auto &addr : field(dev,"addr_info",Json::array())) {
            asio::error_code ec;
            auto ip = asio::ip::make_address_v4(field(addr,"local"),ec);
            if (!ec && !ip.is_loopback()) result.addresses.push_back(ip);
        }
    }
    const auto release = lower(report.probe({"uname","-r"}).text);
    if (!report.request.distro.empty() || release.find("microsoft") != string::npos || release.find("wsl") != string::npos) {
        for (auto &route : lines({"ip","-j","-4","route","show","default"})) {
            asio::error_code ec;
            auto gateway = asio::ip::make_address_v4(field(route,"gateway"),ec);
            if (ec || gateway.is_unspecified()) continue;
            result.gateway = gateway;
            result.interfaceName = field(route,"dev");
            break;
        }
    }
#endif
    return result;
}
void subnetHint(Report &report, const Network &net, Address remote, Address client) {
    if (sameSubnet(remote,client)) {
        report.note("Livox SDK2 / ROS2 主机 IP " + client.to_string());
        return;
    }
    report.note("未找到与 " + remote.to_string() + " 同 /24 的地址，请在「算法外设」中重新开启 MID-360。");
    if (!net.interfaceName.empty()) {
        Address candidate((remote.to_uint() & 0xffffff00u) + (remote.to_bytes()[3] == 2 ? 3 : 2));
        report.note("如需手动配置，可临时添加副地址。");
        report.show({"sudo","ip","addr","replace",candidate.to_string()+"/24","dev",net.interfaceName});
    }
}
} // namespace

std::vector<Device> discoverDevices(Report &report, const Network &net, const std::function<bool()> &stopped) {
    const auto &r = report.request;
    std::vector<Address> targets;
    std::optional<Address> expectedHost;
    if (!r.host.empty()) {
        auto host = asio::ip::make_address_v4(r.host);
        targets.push_back(host);
        if (!discoveryBroadcast(host)) expectedHost = host;
    } else {
        if (net.gateway) targets.push_back(*net.gateway);
        targets.insert(targets.end(),{Address::broadcast(),Address(0x7f000065),loopback()});
    }
    std::vector<std::unique_ptr<Datagram>> listeners;
    string error;
    auto bindAnnouncement = [&](Address addr) {
        listeners.push_back(std::make_unique<Datagram>(r,Channel::announcement,Endpoint{addr,r.port},Endpoint{}));
    };
    // Real MID-360s always broadcast discovery ACKs to 255.255.255.255:<port>,
    // even when queried via unicast --host <ip>.
    try {
        bindAnnouncement(Address::any());
    } catch (const std::system_error &e) {
        if (e.code() != asio::error::address_in_use) throw;
#ifdef __linux__
        // A socket bound to a specific IP without SO_REUSEADDR blocks 0.0.0.0:<port>,
        // while Linux still permits 255.255.255.255:<port> with SO_REUSEADDR.
        try {
            bindAnnouncement(Address::broadcast());
        } catch (const std::system_error &fallback) {
            if (fallback.code() != asio::error::address_in_use &&
                fallback.code() != std::errc::address_not_available) throw;
            error = fallback.what();
        }
#else
        error = e.what();
#endif
    }
    auto request = command(1,0,0,{},0);
#ifndef _WIN32
    std::map<Address, Datagram *> senders;
    if (!listeners.empty() && listeners.front()->destination().address() == Address::any())
        senders[Address::any()] = listeners.front().get();
#endif
    // Real MID-360s silently drop discovery requests whose UDP source port is not <port>.
    for (auto ip : targets) {
        try {
            auto sourceIp = net.local(ip);
#ifndef _WIN32
            auto it = senders.find(sourceIp);
            if (it == senders.end()) {
                auto link = std::make_unique<Datagram>(r,Channel::announcement,Endpoint{sourceIp,r.port},Endpoint{});
                it = senders.emplace(sourceIp,link.get()).first;
                listeners.push_back(std::move(link));
            }
            it->second->sendTo(request,Endpoint{ip,r.port});
#else
            auto link = std::make_unique<Datagram>(r,Channel::command,Endpoint{sourceIp,r.port},Endpoint{ip,r.port});
            link->send(request);
            listeners.push_back(std::move(link));
#endif
        } catch (const std::exception &e) { error = e.what(); }
    }
    std::vector<Device> devices;
    auto end = Clock::now()+2500ms;
    while (!listeners.empty() && !stopped() && Clock::now() < end) {
        for (auto it = listeners.begin(); it != listeners.end();) {
            try {
                (*it)->receive([&](View bytes,Address source){
                    auto device = discovery(bytes);
                    if (!device || (!source.is_unspecified() && device->control.address() != source)) return;
                    if (expectedHost && device->control.address() != *expectedHost) return;
                    for (auto &known : devices) if (known.control == device->control) return;
                    if (devices.empty()) end = std::min(end,Clock::now()+200ms);
                    devices.push_back(*device);
                });
                ++it;
            } catch (const std::exception &e) { error = e.what(); it = listeners.erase(it); }
        }
        std::this_thread::sleep_for(3ms);
    }
    if (stopped()) throw std::runtime_error("已取消 MID-360 检查");
    if (devices.empty()) {
        if (net.gateway) subnetHint(report,net,*net.gateway,net.local(*net.gateway));
        if (!error.empty()) report.note(error);
        throw std::runtime_error("未收到 MID-360 发现响应，请核对雷达开关、主机 IP 和 UDP "+to_string(r.port));
    }
    return devices;
}

namespace {

Bytes exchange(const Request &r, const Device &device, Address client, View request, uint32_t sequence) {
    Datagram link(r,Channel::command,Endpoint{client,0},device.control);
    link.send(request);
    auto end = Clock::now()+1500ms;
    Bytes reply;
    while (reply.empty() && Clock::now() < end) {
        link.receive([&](View data,Address) {
            auto packet = decode(data,1,1);
            if (packet && packet->sequence == sequence) reply.assign(data.begin(),data.end());
        });
        if (reply.empty()) std::this_thread::sleep_for(2ms);
    }
    return reply;
}

Route readRoute(Report &report, const Device &device, Address client) {
    const auto &r = report.request;
    Bytes reply;
    try { reply = exchange(r,device,client,query(2),2); }
    catch (const std::runtime_error &error) {
        if (r.redirect) throw;
        report.note(error.what());
    }
    auto original = route(reply,2);
    report.details["routeSource"] = original ? "device" : "default";
    if (original) return *original;
    if (r.redirect) throw std::runtime_error("无法确认原推流端口，已取消临时切换");
    int control = device.control.port();
    if (control+301 > 65535) throw std::runtime_error("无法确定 MID-360 目标端口");
    report.note("未获取推流配置，正在监听默认点云和 IMU 端口。");
    return {{{client,uint16_t(control+201)},uint16_t(control+200)},
            {{client,uint16_t(control+301)},uint16_t(control+300)}};
}

void reportCounts(Report &report, const Counts &cloud, const Counts &imu, double seconds) {
    auto valid = cloud.valid + imu.valid;
    auto total = cloud.packets + imu.packets;
    auto crcOk = cloud.crcOk + imu.crcOk;
    double crcPercent = total ? 100.*crcOk/total : 0;
    double average = cloud.frames ? double(cloud.points)/cloud.frames : 0;
    report.details["sample"] = {{"seconds",seconds},{"pointPackets",cloud.packets},{"points",cloud.points},
        {"frames",cloud.frames},{"pointsPerFrame",average},{"imuPackets",imu.packets},
        {"validPackets",valid},{"invalidPackets",total-valid},{"crcOk",crcOk},{"crcPercent",crcPercent},
        {"pointPacketHz",cloud.valid/seconds},{"frameHz",cloud.frames/seconds},{"imuHz",imu.valid/seconds}};
    std::ostringstream text;
    text << std::fixed << std::setprecision(2) << "采样 " << seconds << " s\n"
         << "点云 " << cloud.packets << " 包，" << cloud.valid/seconds << " Hz，" << cloud.points << " 点，"
         << cloud.frames/seconds << " 帧/秒，平均 " << average << " 点/帧\n"
         << "IMU " << imu.packets << " 包，" << imu.valid/seconds << " Hz\n"
         << "CRC32 校验 " << crcOk << '/' << total << "（" << crcPercent << "%）";
    report.note(text.str());
    if (valid != total) throw std::runtime_error("检测到无效的 MID-360 数据包");
    if (!cloud.valid || !imu.valid) throw std::runtime_error("点云或 IMU 无数据，请核对仿真状态与推流端口");
}
void sample(Report &report, const Device &device, const Route &original, const InterruptGuard &interrupt) {
    const auto &r = report.request;
    auto host = original.points.destination.address().to_v4();
#ifdef _WIN32
    std::set<uint16_t> reserved{original.points.destination.port(),original.imu.destination.port()};
    auto waitUdpBound = [&](Address ip, uint16_t port) -> bool {
        const auto octets = ip.to_bytes();
        constexpr auto script = R"sh(hex=$(printf '%02X%02X%02X%02X:%04X' "$4" "$3" "$2" "$1" "$5")
any=$(printf '00000000:%04X' "$5")
i=0
while [ "$i" -lt 75 ]; do
  awk -v h="$hex" -v a="$any" '$2==h || $2==a {ok=1} END {exit !ok}' /proc/net/udp && exit 0
  i=$((i+1))
  sleep 0.02
done
exit 1)sh";
        return bool(report.probe({"/bin/sh", "-c", script, "doctor",
            to_string(octets[0]), to_string(octets[1]), to_string(octets[2]), to_string(octets[3]), to_string(port)}));
    };
#endif
    auto open = [&](const Stream &stream) {
        auto bind = stream.destination;
        if (r.redirect) {
#ifdef _WIN32
            // Verify WSL socat has actually bound the ephemeral UDP port before redirecting MID-360.
            std::uniform_int_distribution<int> dist(49152,65535);
            std::random_device random;
            for (int attempt = 0; attempt < 5; ++attempt) {
                uint16_t candidate = uint16_t(dist(random));
                while (!reserved.insert(candidate).second)
                    candidate = candidate == 65535 ? 49152 : uint16_t(candidate+1);
                bind.port(candidate);
                Datagram link(r,Channel::stream,bind,{device.control.address(),stream.source});
                if (waitUdpBound(bind.address().to_v4(), candidate)) return link;
            }
            throw std::runtime_error("无法在 WSL2 内绑定临时 MID-360 接收端口");
#else
            bind.port(0);
#endif
        }
        return Datagram(r,Channel::stream,bind,{device.control.address(),stream.source});
    };
    auto points = open(original.points), imu = open(original.imu);
    report.details["pointsPort"] = points.destination().port();
    report.details["imuPort"] = imu.destination().port();
    report.note("点云端口 " + to_string(points.destination().port()) + "，IMU 端口 " + to_string(imu.destination().port()));
    auto read = [&] {
        Counts cloud, motion;
        auto start = Clock::now();
        auto duration = std::chrono::duration<double>(r.duration.value_or(2.5));
        while (!interrupt.stopped() && Clock::now()-start < duration) {
            bool active = points.receive([&](View data,Address){ cloud.take(data,true); });
            if (imu.receive([&](View data,Address){ motion.take(data,false); })) active = true;
            if (!active) std::this_thread::sleep_for(1ms);
        }
        if (interrupt.stopped()) throw std::runtime_error("已取消 MID-360 采样");
        double elapsed = std::chrono::duration<double>(Clock::now()-start).count();
        reportCounts(report,cloud,motion,std::max(.001,elapsed));
    };
    if (!r.redirect) { read(); return; }
    Route temporary{{points.destination(),original.points.source},{imu.destination(),original.imu.source}};
    uint32_t sequence = 2;
    auto apply = [&](const Route &route) {
        auto id = ++sequence;
        auto response = exchange(r,device,host,redirect(id,route),id);
        if (!applied(response,id)) throw std::runtime_error("未收到有效的 SetParameters 应答");
        bool restored = route.points.destination == original.points.destination && route.imu.destination == original.imu.destination;
        report.details["restored"] = restored;
        report.note(restored ? "已恢复原推流端口" : "已临时切换推流端口");
    };
    if (!interrupt.stopped()) sampleRedirected(original,temporary,apply,read);
    else throw std::runtime_error("已取消 MID-360 采样");
}
} // namespace
} // namespace mid

void lidar(Report &report) {
    using namespace mid;
    const auto &r = report.request;
    Strings command{"SimMaster.Engine","doctor","lidar","check","--port",to_string(r.port),
                    "--duration",to_string(r.duration.value_or(2.5))};
    if (!r.host.empty()) command.insert(command.end(),{"--host",r.host});
    if (r.redirect) command.push_back("--redirect");
    report.show(command);
    report.details["redirect"] = r.redirect;
    if (!r.distro.empty()) report.details["requiredTools"] = Strings{"socat","timeout"};
    if (r.preview) return;
#ifdef _WIN32
    requireSocat(report);
#endif
    InterruptGuard interrupt;
    auto net = network(report);
    auto devices = discoverDevices(report,net,[&]{ return interrupt.stopped(); });
    for (auto &device : devices) {
        auto ip = device.control.address().to_string();
        report.details["devices"].push_back({{"sn",device.serial},{"ip",ip},{"cmdPort",device.control.port()}});
        report.note("MID-360 " + device.serial + " " + ip + ":" + to_string(device.control.port()));
    }
    const auto &device = selectDevice(devices,r.redirect);
    auto ip = device.control.address().to_v4();
    auto route = readRoute(report,device,net.local(ip));
    subnetHint(report,net,ip,route.points.destination.address().to_v4());
    try { sample(report,device,route,interrupt); }
    catch (const std::system_error &e) {
        if (!r.redirect && e.code() == asio::error::address_in_use)
            throw std::runtime_error("推流端口被占用。可停止当前订阅或使用 --redirect 临时切换端口。");
        throw;
    }
}
} // namespace sm::cli::peripheral
