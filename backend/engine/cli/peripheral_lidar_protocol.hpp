#pragma once
#include "core/socket.hpp"
#include "sensors/livox_wire.hpp"

namespace sm::cli::peripheral::mid {
using Endpoint = Udp::endpoint;
using livox_wire::command;
using livox_wire::decode;

struct Device {
    string serial;
    Endpoint control;
};
inline const Device &selectDevice(const std::vector<Device> &devices, bool redirect) {
    if (devices.empty()) throw std::runtime_error("未发现 MID-360");
    if (redirect && devices.size() > 1)
        throw std::runtime_error("发现多台雷达，请用 --host 指定需要临时切换的设备");
    return devices.front();
}
inline Address ipv4(View bytes) {
    return Address(Address::bytes_type{bytes[0],bytes[1],bytes[2],bytes[3]});
}
inline bool sameSubnet(Address a, Address b) {
    return (a.to_uint() >> 8) == (b.to_uint() >> 8);
}
inline std::optional<Device> discovery(View packet) {
    auto response = decode(packet,1,1);
    if (!response || response->id || response->sequence > 1) return {};
    auto data = response->payload;
    if (data.size() != 24 || data[0] || data[1] != 9) return {};
    string serial;
    for (auto c : data.subspan(2,16)) {
        if (!c) break;
        if (c < 32 || c > 126) return {};
        serial += char(c);
    }
    auto ip = ipv4(data.subspan(18,4));
    auto port = load<uint16_t>(&data[22]);
    if (serial.empty() || !port || ip.is_unspecified() || ip.is_multicast() || ip == Address::broadcast()) return {};
    return Device{serial,{ip,port}};
}
struct Stream {
    Endpoint destination;
    uint16_t source;
};
struct Route {
    Stream points, imu;
};
inline Bytes query(uint32_t seq) {
    constexpr uint8_t keys[]{2,0,0,0,6,0,7,0};
    return command(seq,0x101,0,keys,0);
}
inline std::optional<Route> route(View packet, uint32_t seq) {
    auto reply = decode(packet,1,1);
    if (!reply || reply->id != 0x101 || reply->sequence != seq) return {};
    auto payload = reply->payload;
    if (payload.size() != 27 || payload[0] || load<uint16_t>(&payload[1]) != 2) return {};
    Route result{};
    for (size_t offset : {3,15}) {
        auto key = load<uint16_t>(&payload[offset]);
        if ((key != 6 && key != 7) || load<uint16_t>(&payload[offset+2]) != 8) return {};
        auto &stream = key == 6 ? result.points : result.imu;
        auto ip = ipv4(payload.subspan(offset+4,4));
        auto port = load<uint16_t>(&payload[offset+8]);
        auto source = load<uint16_t>(&payload[offset+10]);
        if (stream.source || !port || !source || ip.is_multicast() || ip.is_unspecified() || ip == Address::broadcast()) return {};
        stream = {{ip,port},source};
    }
    if (result.points.destination.address() != result.imu.destination.address()) return {};
    return result;
}
inline Bytes redirect(uint32_t seq, const Route &target) {
    Bytes data(28);
    data[0] = 2;
    auto write = [&](size_t offset, uint8_t key, const Stream &stream) {
        data[offset] = key;
        data[offset+2] = 8;
        auto ip = stream.destination.address().to_v4().to_bytes();
        std::copy(ip.begin(),ip.end(),data.begin()+offset+4);
        store(&data[offset+8],stream.destination.port());
        store(&data[offset+10],stream.source);
    };
    write(4,6,target.points);
    write(16,7,target.imu);
    return command(seq,0x100,0,data,0);
}
inline bool applied(View packet, uint32_t seq) {
    auto reply = decode(packet,1,1);
    return reply && reply->sequence == seq && reply->id == 0x100 && !reply->payload.empty() && !reply->payload[0];
}

// Even a lost SetParameters acknowledgment may mean the destination changed.
inline void sampleRedirected(const Route &original, const Route &temporary, auto apply, auto sample) {
    std::exception_ptr failure;
    try {
        apply(temporary);
        sample();
    } catch (...) { failure = std::current_exception(); }
    try { apply(original); }
    catch (const std::exception &e) {
        throw std::runtime_error("恢复 MID-360 推流失败，请重新开启雷达并核对目标端口。" + string(e.what()));
    }
    if (failure) std::rethrow_exception(failure);
}

struct Counts {
    uint64_t packets = 0, crcOk = 0, valid = 0, points = 0, frames = 0;
    int lastFrame = -1;
    void take(View data, bool cloud) {
        ++packets;
        if (data.size() < 36 || livox_wire::checksum(data.subspan(28)) != load<uint32_t>(&data[24])) return;
        ++crcOk;
        if (data[0] || load<uint16_t>(&data[1]) != data.size()) return;
        auto type = data[10];
        auto count = load<uint16_t>(&data[5]);
        if (!cloud) {
            if (!type && count == 1 && data.size() == 60) ++valid;
            return;
        }
        if (type != 1 && type != 2) return;
        if (!count || data.size() != 36u + unsigned(count)*(type == 1 ? 14 : 8)) return;
        ++valid;
        points += count;
        if (lastFrame != data[9]) { lastFrame = data[9]; ++frames; }
    }
};
} // namespace sm::cli::peripheral::mid
