#pragma once
#include "core/base.hpp"
#include <miniz.h>

namespace sm::livox_wire {
inline uint16_t crc16(View data) {
    uint16_t crc = 0xffff;
    for (auto byte : data) {
        crc ^= uint16_t(byte)<<8;
        for (int i=0; i<8; ++i) crc = uint16_t((crc<<1)^((crc&0x8000) ? 0x1021 : 0));
    }
    return crc;
}
inline uint32_t checksum(View data) { return uint32_t(mz_crc32(0,data.data(),data.size())); }

inline Bytes command(uint32_t seq, uint16_t id, uint8_t type, View data, uint8_t sender = 1) {
    Bytes packet(24+data.size());
    packet[0] = 170;
    store<uint16_t>(&packet[2],uint16_t(packet.size()));
    store(&packet[4],seq); store(&packet[8],id);
    packet[10] = type; packet[11] = sender;
    store(&packet[18],crc16(View(packet).first(18)));
    store(&packet[20],checksum(data));
    std::copy(data.begin(),data.end(),packet.begin()+24);
    return packet;
}
struct Command {
    uint32_t sequence;
    uint16_t id;
    View payload;
};
inline std::optional<Command> decode(View packet, uint8_t type, uint8_t sender) {
    if (packet.size()<24 || packet[0]!=170 || packet[1] || packet[10]!=type || packet[11]!=sender ||
        load<uint16_t>(&packet[2])!=packet.size() || crc16(packet.first(18))!=load<uint16_t>(&packet[18]) ||
        checksum(packet.subspan(24))!=load<uint32_t>(&packet[20])) return {};
    return Command{load<uint32_t>(&packet[4]),load<uint16_t>(&packet[8]),packet.subspan(24)};
}
} // namespace sm::livox_wire
