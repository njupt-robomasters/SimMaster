#include "livox.hpp"
#include <civetweb.h>

namespace sm {
Scan Scan::parse(View data) {
    require(data.size() >= 32 && load<uint32_t>(data.data()) == 0x534d4c44, "Invalid SMLD header");
    auto flags = load<uint32_t>(&data[4]);
    auto count = load<uint32_t>(&data[12]);
    auto size = load<uint32_t>(&data[28]);
    require(flags <= 1 && count <= 250000 && size == data.size() - 32 && size == count * (flags ? 16 : 12),
            "Invalid SMLD length");
    Scan scan{};
    scan.stamp = load<uint64_t>(&data[16]);
    scan.sensor = load<uint32_t>(&data[8]);
    scan.points.resize(count);
    auto p = data.data() + 32;
    for (auto &point : scan.points) {
        for (auto &v : point.position) {
            v = load<float>(p);
            require(std::isfinite(v), "Invalid SMLD coordinate");
            p += 4;
        }
        point.intensity = flags ? p[0] : 100;
        if (flags) {
            point.tag = p[1];
            p += 4;
        }
    }
    return scan;
}

Scan Scan::parse(const Json &payload) {
    Scan scan{};
    scan.stamp = field(payload, "timestampNs", nowNs());
    scan.sensor = field(payload, "sensorIndex", 0u);
    auto encoded = field(payload, "smldBase64");
    if (!encoded.empty()) {
        require(encoded.size() <= (6 << 20), "SMLD too large");
        Bytes decoded(encoded.size());
        size_t n = decoded.size();
        require(mg_base64_decode(encoded.data(), encoded.size(), decoded.data(), &n) == -1 && n > 0,
                "Invalid SMLD encoding");
        scan = parse(View(decoded.data(), n - 1)); // CivetWeb includes the terminating zero.
    } else if (payload.contains("points")) {
        auto &points = payload.at("points");
        require(points.is_array() && points.size() <= 250000, "Invalid SMLD point list");
        for (auto &item : points) {
            auto &p = scan.points.emplace_back();
            if (item.is_array()) {
                require(item.size() >= 3, "Invalid SMLD point");
                for (int i = 0; i < 3; ++i) {
                    p.position[i] = item.at(i).get<double>();
                    require(std::isfinite(p.position[i]), "Invalid SMLD coordinate");
                }
                p.intensity = item.size() > 3 ? uint8_t(std::clamp(item.at(3).get<int>(), 0, 255)) : 100;
                p.tag = item.size() > 4 ? uint8_t(std::clamp(item.at(4).get<int>(), 0, 255)) : 0;
            } else {
                p.position = vectorOf(item);
                for (double v : p.position) require(std::isfinite(v), "Invalid SMLD coordinate");
                p.intensity = uint8_t(std::clamp(field(item, "reflectivity", 100), 0, 255));
                p.tag = uint8_t(std::clamp(field(item, "tag", 0), 0, 255));
            }
        }
    }
    if (payload.contains("imu")) {
        auto append = [&](const Json &entry) {
            if (!entry.is_object()) return;
            auto &motion = scan.motion.emplace_back();
            motion.stamp = field(entry, "timestampNs", scan.stamp);
            if (entry.contains("angularVelocity")) {
                motion.sample.gyro = vectorOf(entry.at("angularVelocity"));
                for (double v : motion.sample.gyro) require(std::isfinite(v), "Invalid IMU angular velocity");
            }
            motion.sample.force = entry.contains("specificForce") ? vectorOf(entry.at("specificForce")) : Vec{0, 0, 9.81};
            for (double v : motion.sample.force) require(std::isfinite(v), "Invalid IMU specific force");
        };
        auto &motion = payload.at("imu");
        if (motion.is_array()) {
            require(motion.size() <= 2048, "Invalid IMU batch");
            for (auto &imu : motion) append(imu);
        } else {
            append(motion);
        }
    }
    return scan;
}
} // namespace sm
