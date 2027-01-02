#pragma once
#include "peripheral.hpp"
#include "peripheral_lidar_protocol.hpp"

namespace sm::cli::peripheral::mid {
enum class Channel { command, announcement, stream };
inline bool discoveryBroadcast(Address address) {
    return address == Address::broadcast() || address.to_bytes().back() == 255;
}

inline Strings wslDatagramCommand(const Request &r, Channel channel, const Endpoint &bind, const Endpoint &peer) {
    auto ip = bind.address().to_string();
    auto host = peer.address().to_string();
    Strings args{"timeout",to_string(10+int(std::ceil(r.duration.value_or(2.5)))),"socat","-T15"};
    if (channel == Channel::command) {
        string address = discoveryBroadcast(peer.address().to_v4())
            ? "UDP4-DATAGRAM:"+host+":"+to_string(peer.port())+",broadcast"
            : "UDP4:"+host+":"+to_string(peer.port());
        string binding = ",bind="+ip;
        if (bind.port()) binding += ":"+to_string(bind.port())+",reuseaddr";
        args.insert(args.end(),{"STDIO",address+binding});
    } else {
        string address = "UDP4-RECV:"+to_string(bind.port())+",bind="+ip+",rcvbuf=2097152";
        if (channel == Channel::announcement) address += ",reuseaddr";
        else address += ",range="+host+"/32,sourceport="+to_string(peer.port());
        args.insert(args.end(),{"-u",address,"STDOUT"});
    }
    return args;
}

// WSL forwards datagrams over stdio. Reads can split or combine messages,
// so never infer the UDP boundary from a pipe's current byte count.
class Framer {
    static constexpr size_t kMaxPending = 256 * 1024;
    bool stream;
    Bytes pending;
    size_t first = 0;
public:
    explicit Framer(bool data) : stream(data) {}
    void add(View bytes) {
        if (first) {
            pending.erase(pending.begin(),pending.begin()+first);
            first = 0;
        }
        require(pending.size() + bytes.size() <= kMaxPending, "MID-360 数据缓冲溢出");
        pending.insert(pending.end(),bytes.begin(),bytes.end());
    }
    View next() {
        auto bytes = View(pending).subspan(first);
        if (!stream && !bytes.empty() && (bytes[0] != 0xaa || (bytes.size() >= 2 && bytes[1] != 0))) {
            for (size_t i = 0; i + 1 < bytes.size(); ++i) {
                if (bytes[i] == 0xaa && bytes[i + 1] == 0) {
                    first += i;
                    bytes = View(pending).subspan(first);
                    break;
                }
            }
        }
        if (bytes.size() < 4) return {};
        if (!stream && (bytes[0] != 0xaa || bytes[1] != 0)) throw std::runtime_error("MID-360 数据长度无效");
        if (stream && bytes[0] != 0) throw std::runtime_error("MID-360 数据长度无效");
        size_t size = load<uint16_t>(&bytes[stream ? 1 : 2]);
        if (size < (stream ? 36u : 24u) || size > 4096) throw std::runtime_error("MID-360 数据长度无效");
        if (stream && bytes.size() >= 11) {
            const uint8_t dataType = bytes[10];
            const bool validType = (dataType == 0 && size == 60) ||
                                   (dataType == 1 && (size - 36) % 14 == 0) ||
                                   (dataType == 2 && (size - 36) % 8 == 0);
            if (!validType) throw std::runtime_error("MID-360 数据长度无效");
        }
        if (bytes.size() < size) return {};
        first += size;
        return bytes.first(size);
    }
};

class Datagram {
    Endpoint remote,local;
    Channel kind;
#ifdef _WIN32
    Framer frames;
    std::unique_ptr<WslPipe> pipe;
#else
    asio::io_context io;
    Udp::socket socket{io,Udp::v4()};
#endif
public:
    Datagram(const Request &request, Channel channel, Endpoint bind, Endpoint peer)
        : remote(peer), local(bind), kind(channel)
#ifdef _WIN32
        , frames(channel == Channel::stream)
#endif
    {
#ifdef _WIN32
        pipe = std::make_unique<WslPipe>(request.distro,wslDatagramCommand(request,channel,bind,peer));
#else
        (void)request;
        if (channel == Channel::command) {
            socket.set_option(asio::socket_base::broadcast(true));
            if (bind.port()) socket.set_option(asio::socket_base::reuse_address(true));
        }
        if (channel == Channel::announcement) {
            socket.set_option(asio::socket_base::reuse_address(true));
            socket.set_option(asio::socket_base::broadcast(true));
        }
        if (channel == Channel::stream) socket.set_option(asio::socket_base::receive_buffer_size(2*1024*1024));
        socket.bind(bind);
        local = socket.local_endpoint();
        socket.non_blocking(true);
#endif
    }
    const Endpoint &destination() const { return local; }
    void send(View packet) {
#ifdef _WIN32
        pipe->write(packet);
#else
        socket.send_to(asio::buffer(packet.data(),packet.size()),remote);
#endif
    }
    void sendTo(View packet, const Endpoint &target) {
#ifdef _WIN32
        require(target == remote, "WSL datagram target mismatch");
        pipe->write(packet);
#else
        socket.send_to(asio::buffer(packet.data(),packet.size()),target);
#endif
    }
    bool receive(auto consume) {
#ifdef _WIN32
        auto data = frames.next();
        if (data.empty()) {
            std::array<uint8_t,32768> chunk;
            auto count = pipe->read(chunk);
            if (!count) return false;
            frames.add(View(chunk).first(count));
            data = frames.next();
            if (data.empty()) return false;
        }
        auto source = kind == Channel::announcement || discoveryBroadcast(remote.address().to_v4())
            ? Address::any() : remote.address().to_v4();
        consume(data,source);
#else
        std::array<uint8_t,4096> buffer;
        Endpoint from;
        asio::error_code ec;
        auto count = socket.receive_from(asio::buffer(buffer),from,0,ec);
        if (ec == asio::error::would_block || ec == asio::error::try_again ||
            ec == asio::error::connection_refused || ec == asio::error::connection_reset) return false;
        if (ec) throw std::system_error(ec);
        if (kind == Channel::stream && from != remote) return false;
        if (kind == Channel::command && (from.port() != remote.port() ||
            (!discoveryBroadcast(remote.address().to_v4()) && from.address() != remote.address()))) return false;
        consume(View(buffer).first(count),from.address().to_v4());
#endif
        return true;
    }
};

struct Network {
    std::vector<Address> addresses;
    std::optional<Address> gateway;
    string interfaceName;
    Address local(Address ip) const {
        if (ip.is_loopback()) return loopback();
        for (auto host : addresses) if (host != ip && sameSubnet(host,ip)) return host;
        return Address::any();
    }
};
std::vector<Device> discoverDevices(Report &report, const Network &net, const std::function<bool()> &stopped);
} // namespace sm::cli::peripheral::mid
