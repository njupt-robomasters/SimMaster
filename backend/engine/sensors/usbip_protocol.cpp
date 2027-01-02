#include "usbip.hpp"
#include <sstream>

namespace sm::usbip {
namespace {
uint32_t network(View bytes, size_t offset) {
    return (uint32_t(bytes[offset]) << 24) | (uint32_t(bytes[offset+1]) << 16) |
           (uint32_t(bytes[offset+2]) << 8) | bytes[offset+3];
}
void request(uint8_t op, const string &bus, const Read &read, const Write &write) {
    Bytes packet(bus.empty() ? 8 : 40);
    packet[0] = 1; packet[1] = 0x11; packet[2] = 0x80; packet[3] = op;
    std::copy(bus.begin(), bus.end(), packet.begin()+8);
    write(packet);
    std::array<uint8_t,8> reply{};
    read(reply);
    require(network(reply,0) == (0x01110000u | op) && network(reply,4) == 0,
            "USB/IP 请求失败，请检查外设开关与占用情况");
}
string busId(View description) {
    const auto first = description.begin() + 256;
    return {first, std::find(first, first + 32, 0)};
}

// Bound the complete exchange, including peers sending only part of a frame.
// ASIO's synchronous retry path may wait beyond SO_RCVTIMEO.
class Handshake {
    Socket &socket;
    const Clock::time_point deadline = Clock::now()+5s;
    template<class Transfer> void all(size_t size, Transfer transfer) const {
        size_t done = 0;
        while (done < size) {
            require(Clock::now() < deadline,"USB/IP 握手超时");
            asio::error_code error;
            auto count = transfer(done,error);
            if (error == asio::error::would_block || error == asio::error::try_again) {
                std::this_thread::sleep_for(1ms);
                continue;
            }
            if (error) throw std::system_error(error);
            require(count > 0,"USB/IP 已断开连接");
            done += count;
        }
    }
public:
    explicit Handshake(Socket &connection) : socket(connection) { socket.non_blocking(true); }
    Read read = [this](std::span<uint8_t> bytes) {
        all(bytes.size(),[&](size_t offset, asio::error_code &ec) {
            return socket.read_some(asio::buffer(bytes.data()+offset,bytes.size()-offset),ec);
        });
    };
    Write write = [this](View bytes) {
        all(bytes.size(),[&](size_t offset, asio::error_code &ec) {
            return socket.write_some(asio::buffer(bytes.data()+offset,bytes.size()-offset),ec);
        });
    };
};
}

Devices listDevices(const Read &read, const Write &write) {
    request(5,{},read,write);
    std::array<uint8_t,4> count{};
    read(count);
    const auto n = network(count,0);
    require(n <= 64,"USB/IP 设备数量异常");
    Devices found;
    for (unsigned i = 0; i < n; ++i) {
        std::array<uint8_t,312> device{};
        read(device);
        const auto bus = busId(device);
        Bytes interfaces(device.back()*4);
        if (!interfaces.empty()) read(interfaces);
        bool video = false;
        for (size_t j = 0; j < interfaces.size(); j+=4) video |= interfaces[j] == 14;
        if (serialBus(bus)) found[bus] = "serial";
        if (bus == camera) found[bus] = video ? "uvc" : "u3v";
    }
    return found;
}
Imported importDevice(const string &bus, const Read &read, const Write &write) {
    require(serialBus(bus) || bus == camera,"未知 USB/IP 总线");
    request(3,bus,read,write);
    std::array<uint8_t,312> device{};
    read(device);
    const auto number = network(device,288), address = network(device,292), speed = network(device,296);
    require(busId(device) == bus && number && number <= 65535 && address && address <= 65535 &&
            (speed == 1 || speed == 2 || speed == 3 || speed == 5 || speed == 6),
            "USB/IP 设备地址或速度异常");
    return {(number << 16) | address, int(speed)};
}

Socket connect(asio::io_context &context, const string &host, int port, std::chrono::milliseconds timeout) {
    Socket sock(context);
    asio::error_code error = asio::error::timed_out;
    sock.async_connect({asio::ip::make_address_v4(host),uint16_t(port)},
                       [&](const asio::error_code &ec) { error = ec; });
    context.run_for(timeout);
    if (error) {
        sock.close();
        context.restart();
        context.run();
        throw std::runtime_error("无法连接 USB/IP " + host + ":" + to_string(port));
    }
    sock.set_option(Tcp::no_delay(true));
    return sock;
}
Devices queryDevices(const string &host, int port) {
    asio::io_context context;
    auto sock = connect(context,host,port,2s);
    Handshake wire(sock);
    return listDevices(wire.read,wire.write);
}
Imported importSocket(Socket &sock, const string &bus) {
    Handshake wire(sock);
    auto result = importDevice(bus,wire.read,wire.write);
    sock.non_blocking(false);
    sock.native_non_blocking(false);
    return result;
}

Strings hosts(const string &host, bool wsl, bool mirrored, string_view routes) {
    if (!host.empty()) return {host};
    Strings result{"127.0.0.1"};
    if (!wsl || mirrored) return result;
    for (auto &line : split(routes,'\n')) {
        std::istringstream input(line);
        string iface, destination, gateway;
        unsigned flags;
        if (!(input >> iface >> destination >> gateway >> std::hex >> flags) ||
            destination != "00000000" || !(flags & 2) || gateway.size() != 8) continue;
        uint32_t bits = 0;
        const auto end = gateway.data()+gateway.size();
        auto parsed = std::from_chars(gateway.data(),end,bits,16);
        if (parsed.ec != std::errc{} || parsed.ptr != end || !bits) continue;
        Address::bytes_type bytes{};
        for (size_t i = 0; i < bytes.size(); ++i) bytes[i] = uint8_t(bits >> (8*i));
        result.push_back(Address(bytes).to_string());
        break;
    }
    return result;
}
std::pair<string,uint16_t> reverseEndpoint(const string &expected, const std::function<string(const string &,int)> &route) {
    if (expected.empty() || expected == "127.0.0.1") return {"127.0.0.1",0};
    return {route(expected,defaultPort),0};
}
bool allowedPeer(const string &expected, const string &peer) {
    return peer == expected || ((expected.empty() || expected == "127.0.0.1") && peer.starts_with("127."));
}
int decimal(string_view value, int otherwise) {
    if (value.empty() || value.front() == '-') return otherwise;
    int n = -1;
    const auto end = value.data()+value.size();
    auto result = std::from_chars(value.data(),end,n);
    return result.ec == std::errc{} && result.ptr == end && n >= 0 ? n : otherwise;
}
bool validLocalId(string_view value) {
    auto separator = value.find('-');
    return separator != value.npos && decimal(value.substr(0,separator)) > 0 &&
           decimal(value.substr(separator+1)) > 0;
}
Ports parsePorts(string_view text) {
    Ports result;
    for (auto &line : split(text,'\n')) {
        std::istringstream input(line);
        string number, status, speed, socket;
        Port item;
        if (!(input >> item.hub >> number >> status >> speed >> item.device >> socket >> item.local)) continue;
        const int port = decimal(number);
        item.state = decimal(status);
        item.speed = decimal(speed,0);
        if ((item.hub == "hs" || item.hub == "ss") && port >= 0 && item.state >= 0 &&
            (item.local == "0-0" || validLocalId(item.local))) result[port] = item;
    }
    return result;
}
int freePort(const Ports &ports, int speed, const std::set<int> &avoid) {
    const string_view hub = speed >= 5 ? "ss" : "hs";
    int fallback = -1;
    for (auto &[number,port] : ports) {
        if (port.hub != hub || !port.idle()) continue;
        if (!avoid.contains(number)) return number;
        if (fallback < 0) fallback = number;
    }
    return fallback;
}
Strings modulesFor(const Devices &devices) {
    Strings modules{"vhci-hcd"};
    if (std::any_of(devices.begin(), devices.end(),
                    [](const auto &item) { return serialBus(item.first) || item.second == "serial"; }))
        modules.push_back("cdc-acm");
    if (auto it = devices.find(camera); it != devices.end() && it->second == "uvc") modules.push_back("uvcvideo");
    return modules;
}
bool evaluateLinuxReadiness(const LinuxReadiness &r, bool needElevation) {
    if (!r.vhciAvailable) return false;
    if (!needElevation) return true;
    if (r.isRoot || r.wslInterop) return true;
    if (r.noNewPrivs) return false;
    if (r.passwordlessSudo) return true;
    return r.pkexecAvailable && r.graphicalSession && r.polkitAgentRunning;
}
string findTool(const string &name, const std::function<bool(const string &)> &exists) {
    for (auto dir : {"/usr/sbin/", "/sbin/", "/usr/bin/", "/bin/"}) {
        const string path = dir + name;
        if (exists(path)) return path;
    }
    return {};
}
} // namespace sm::usbip
