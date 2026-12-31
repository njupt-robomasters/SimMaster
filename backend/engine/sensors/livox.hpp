#pragma once
#include "physics/world.hpp"

namespace sm {
struct ReturnPoint {
    Vec position{};
    uint8_t intensity = 0, tag = 0;
};
struct Scan {
    uint64_t stamp;
    std::vector<ReturnPoint> points;
    struct Motion { uint64_t stamp; Imu sample; };
    std::vector<Motion> motion;
    unsigned sensor = 0;
    bool endOfSweep = true;
    static Scan parse(View data);
    static Scan parse(const Json &payload);
};
class Livox {
    using Endpoint = Udp::endpoint;
    using Fields = std::map<uint16_t,Bytes>;
    Bytes identity = Bytes(24);
    Fields values;
    std::array<Endpoint,3> destinations;
    std::array<uint16_t,5> ports{};
    uint16_t imuSequence = 0;
    uint32_t stateSequence = 0;
    uint64_t timestamp = 0;
    Bytes configure(View data);
    Bytes query(std::span<const uint16_t> keys, bool push);
    Bytes value(uint16_t key);
public:
    Livox(unsigned index, const Json &mount, const std::array<Udp::endpoint,5> &source,
        Address target, uint16_t point, uint16_t imu, uint16_t state);
    bool pointsEnabled() const { return values.at(3)[0] && values.at(0x1a)[0] == 1 && points().port(); }
    bool imuEnabled() const { return values.at(0x1c)[0] && values.at(0x1a)[0] == 1 && imu().port(); }
    const Endpoint &state() const { return destinations[0]; }
    const Endpoint &points() const { return destinations[1]; }
    const Endpoint &imu() const { return destinations[2]; }
    Bytes respond(View data, bool discovery);
    Bytes announcement();
    Bytes push();
    View encode(std::span<uint8_t> packet, std::span<const ReturnPoint> points, uint64_t stamp, uint8_t frame, uint16_t counter);
    View encode(std::span<uint8_t> packet, const Imu &imu, uint64_t stamp);
};
} // namespace sm
