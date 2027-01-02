#include "lidar.hpp"
#include "precision_timer.hpp"

namespace sm {
namespace {
bool sent(Udp::socket &socket, View bytes, const Udp::endpoint &endpoint) {
    if (!endpoint.port()) return false;
    asio::error_code ec;
    auto n = socket.send_to(asio::buffer(bytes.data(),bytes.size()),endpoint,0,ec);
    return !ec && n==bytes.size();
}
}
struct Lidar::Device {
    std::array<Udp::socket,5> sockets{Udp::socket(io()),Udp::socket(io()),Udp::socket(io()),Udp::socket(io()),Udp::socket(io())};
#ifdef __linux__
    Udp::socket broadcastDiscovery{io()};
#endif
    std::array<Udp::endpoint,5> source;
    std::optional<Livox> protocol;
    int pointCount = 0, scanCount = 0, imuCount = 0;
    std::atomic<double> pointsPerSec{0}, scansPerSec{0}, imuPerSec{0};
    std::array<uint8_t,1380> packet;
    std::mt19937 rng{0x360};
    std::normal_distribution<double> distribution;
    uint8_t frame = 0;
    uint16_t packetCounter = 0;
    bool ephemeral;
    Device(unsigned index, const Json &mount, const LidarRoute &route, int port, bool ephemeral) : ephemeral(ephemeral) {
        Address local = route.local;
        if (!ephemeral && !route.explicitLocal && local.is_loopback()) local = Address(0x7f000065+index);
        int offset = 0;
        for (;;) {
            try {
                for (int i=0; i<5; ++i) {
                    auto &socket = sockets[i];
                    socket.open(Udp::v4());
                    if (!i && !ephemeral) {
#ifdef __linux__
                        // Allow coexisting with Livox-SDK2 / doctor binding 0.0.0.0:56000;
                        // sockets[1..4] remain exclusive so multi-instance offset += 10 stays intact.
                        socket.set_option(asio::socket_base::reuse_address(true));
#endif
                        socket.set_option(asio::socket_base::broadcast(true));
                    }
                    socket.bind({local,uint16_t(ephemeral ? 0 : 56000+100*i+offset)});
                    socket.non_blocking(true);
                    source[i] = socket.local_endpoint();
                }
#ifdef __linux__
                if (!ephemeral) {
                    asio::error_code ec;
                    broadcastDiscovery.open(Udp::v4(),ec);
                    if (!ec) broadcastDiscovery.set_option(asio::socket_base::reuse_address(true),ec);
                    if (!ec) broadcastDiscovery.set_option(asio::socket_base::broadcast(true),ec);
                    if (!ec) broadcastDiscovery.bind({Address::broadcast(),source[0].port()},ec);
                    if (!ec) broadcastDiscovery.non_blocking(true,ec);
                    if (ec) {
                        asio::error_code ignored;
                        broadcastDiscovery.close(ignored);
                    }
                }
#endif
                break;
            } catch (const std::system_error &e) {
                for (auto &socket : sockets) socket.close();
#ifdef __linux__
                asio::error_code ignored;
                broadcastDiscovery.close(ignored);
#endif
                if (e.code()==asio::error::address_in_use && !ephemeral && offset<8000) offset += 10;
                else if (local!=route.local) { local = route.local; offset = 0; }
                else throw;
            }
        }
        auto pointPort = (port == 56301 && !ephemeral ? port+offset : port)+index;
        require(pointPort<=65535,"Invalid LiDAR destination port");
        protocol.emplace(index,mount,source,route.target,uint16_t(pointPort),
            uint16_t(ephemeral ? 0 : 56401+offset+index),uint16_t(ephemeral ? 0 : 56201+offset+index));
    }
    void report(double duration) {
        pointsPerSec = std::exchange(pointCount,0)/duration;
        scansPerSec = std::exchange(scanCount,0)/duration;
        imuPerSec = std::exchange(imuCount,0)/duration;
        if (protocol->state().port()) sent(sockets[2],protocol->push(),protocol->state());
        if (!ephemeral) {
#ifdef __linux__
            sent(sockets[0],protocol->announcement(),{Address::broadcast(),source[0].port()});
#else
            sent(sockets[0],protocol->announcement(),{protocol->points().address(),source[0].port()});
#endif
        }
    }
    void receiveFrom(Udp::socket &socket, bool isDiscovery, std::atomic<uint64_t> &recent) {
        std::array<uint8_t,4096> buffer;
        for (int k=0; k<8; ++k) {
            Udp::endpoint from;
            asio::error_code ec;
            auto n = socket.receive_from(asio::buffer(buffer),from,0,ec);
            if (ec) break;
            if (from.address()!=protocol->points().address()) continue;
#ifdef __linux__
            // Match physical MID-360 UDP 56000 behavior: ignore ephemeral source ports and broadcast ACKs.
            if (isDiscovery && !ephemeral && from.port()!=source[0].port()) continue;
#endif
            auto response = protocol->respond(View(buffer.data(),n),isDiscovery);
            if (response.empty()) continue;
            if (!isDiscovery) recent = nowNs();
#ifdef __linux__
            const Udp::endpoint replyTo = (isDiscovery && !ephemeral)
                ? Udp::endpoint{Address::broadcast(),source[0].port()}
                : from;
#else
            const Udp::endpoint replyTo = from;
#endif
            sent(isDiscovery ? sockets[0] : socket,response,replyTo);
        }
    }
    void receive(std::atomic<uint64_t> &recent) {
        receiveFrom(sockets[0],true,recent);
#ifdef __linux__
        if (broadcastDiscovery.is_open()) receiveFrom(broadcastDiscovery,true,recent);
#endif
        receiveFrom(sockets[1],false,recent);
    }
    void publishImu(const Scan &scan) {
        if (!protocol->imuEnabled()) return;
        for (const auto &motion : scan.motion) {
            auto encoded = protocol->encode(packet,motion.sample,motion.stamp);
            if (sent(sockets[4],encoded,protocol->imu())) ++imuCount;
        }
    }
    void publishPoints(Scan &scan, double noiseMm) {
        if (!protocol->pointsEnabled() || scan.points.empty()) return;
        if (noiseMm>0) for (auto &p : scan.points) {
            double length = mju_norm3(p.position.data());
            if (length > 0) mju_scl3(p.position.data(),p.position.data(),std::max(.0,1+distribution(rng)*noiseMm*.001/length));
        }
        int count = 0;
        for (size_t offset=0; offset<scan.points.size(); offset+=96) {
            auto part = std::span(scan.points).subspan(offset,std::min<size_t>(96,scan.points.size()-offset));
            auto encoded = protocol->encode(packet,part,scan.stamp+offset*5000,frame,packetCounter++);
            if (sent(sockets[3],encoded,protocol->points())) count += int(part.size());
        }
        if (count) {
            pointCount += count;
            if (scan.endOfSweep) {
                ++frame;
                packetCounter = 0;
                ++scanCount;
            }
        }
    }
    void publish(Scan &scan, double noiseMm) {
        publishImu(scan);
        publishPoints(scan,noiseMm);
    }
};
Lidar::Lidar(Log &logger, const LidarRoute &route, int port, bool ephemeral, const Json &mounts, std::shared_ptr<Scanner> source)
    : log(logger), scanner(std::move(source)) {
    require(port>0 && port<=65535 && mounts.size()<=32,"Invalid LiDAR configuration");
    if (mounts.empty()) devices.emplace_back(std::make_unique<Device>(0,Json::object(),route,port,ephemeral));
    for (auto &mount : mounts) devices.emplace_back(std::make_unique<Device>(unsigned(devices.size()),mount,route,port,ephemeral));
    latestIncoming.resize(devices.size());
    if (scanner) scanner->enabled = true;
    worker = std::jthread([this](std::stop_token stop){ loop(stop); });
}
Lidar::~Lidar() {
    if (scanner) scanner->enabled = false;
    worker.request_stop();
    worker.join();
}
void Lidar::loop(std::stop_token stop) {
    try {
        std::vector<Scan> scans;
        std::vector<std::optional<Scan>> external(devices.size());
        auto nextImu = Clock::now();
        auto window = nextImu;
        uint64_t rtTick = 0;
        uint64_t lastStampNs = 0;
        auto publish = [&](Scan &scan){ devices.at(scan.sensor)->publish(scan,noise); };
        while (!stop.stop_requested()) {
            const auto now = Clock::now();
            for (auto &device : devices) device->receive(recent);
            if (scanner && now >= nextImu) {
                nextImu += 5ms;
                if (now > nextImu + 50ms) nextImu = now + 5ms;
                else if (nextImu < now + 2ms) nextImu = now + 2ms;
                uint64_t wallStampNs = nowNs();
                if (wallStampNs <= lastStampNs) wallStampNs = lastStampNs + 1;
                lastStampNs = wallStampNs;
                const uint64_t nextStep = rtTick + 1;
                const bool castRays = (nextStep % 2) == 0;
                const bool endOfSweep = (nextStep % 20) == 0;
                if (scanner->readImu(scans, wallStampNs)) {
                    rtTick = nextStep;
                    for (const auto &s : scans) devices.at(s.sensor)->publishImu(s);
                    if (castRays) {
                        scanner->castRays(scans, endOfSweep);
                        const double noiseMm = noise.load();
                        for (auto &s : scans) devices.at(s.sensor)->publishPoints(s, noiseMm);
                    }
                }
            }
            {
                std::lock_guard lock(gate);
                for (size_t i = 0; i < latestIncoming.size(); ++i) {
                    if (latestIncoming[i]) {
                        external[i] = std::move(latestIncoming[i]);
                        latestIncoming[i].reset();
                    }
                }
            }
            for (auto &slot : external) {
                if (slot) {
                    publish(*slot);
                    slot.reset();
                }
            }
            const auto after = Clock::now();
            if (after - window >= 1s) {
                auto elapsed = std::chrono::duration<double>(after - window).count();
                for (auto &device : devices) device->report(elapsed);
                window = after;
            }
            auto wakeAt = after + 1ms;
            if (scanner && nextImu < wakeAt) wakeAt = nextImu;
            if (wakeAt > after) waitUntil(wakeAt);
        }
    } catch (const std::exception &e) { log.write("MID360",e.what(),true); }
}
void Lidar::submit(Scan scan) {
    require(scan.sensor < devices.size(),"Invalid LiDAR mount");
    std::lock_guard guard(gate);
    latestIncoming[scan.sensor] = std::move(scan);
}
void Lidar::status(Json &value) {
    auto &device = *devices.front();
    value["mid360UdpEnabled"] = true;
    value["lidarSourceIp"] = device.source[1].address().to_string();
    value["lidarPointHz"] = std::round(device.scansPerSec.load());
    value["lidarImuHz"] = std::round(device.imuPerSec.load());
    value["mid360PointsPerSec"] = std::round(device.pointsPerSec.load());
    value["lidarPorts"] = {{"discovery",device.source[0].port()},{"control",device.source[1].port()},
        {"state",device.source[2].port()},{"points",device.source[3].port()},{"imu",device.source[4].port()}};
}
} // namespace sm
