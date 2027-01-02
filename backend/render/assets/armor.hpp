#pragma once
#include "arena_coordinate_frame.hpp"
#include "frame_state.hpp"
#include "robot_manifest.hpp"
#include <array>
#include <cmath>

namespace render::armor {
inline constexpr int Robot = 21, Base = 22, Outpost = 23;
inline constexpr int BaseTile = 5, OutpostTile = 6;
inline constexpr float Width = .115f, Height = .100f;
inline constexpr std::array<float, 4> Black{.005f, .006f, .009f, 1.f};
inline constexpr const char *Atlas = "robots/shared/armor-matrix.png";
inline constexpr const char *Module = "robots/shared/armor-module.glb";
inline constexpr const char *RearLed = "robots/shared/rear-led.glb";

// One-based atlas cell in row-major order. Zero disables the entire display.
inline int robotTile(const RobotRenderState &r) {
    if (!r.lightsOn || r.hp <= 0 || r.ledState == RobotLedState::Off ||
        r.ledState == RobotLedState::Offline || r.ledState == RobotLedState::Respawning) return 0;
    switch (r.unitNumber) {
        case 1: return 1;
        case 3: return 2;
        case 4: return 3;
        case 7: return 4;
        default: return 0;
    }
}

using Point = std::array<float, 3>;
struct Mount {
    std::string link;
    unsigned id;
    Point center, normal, right, up;
    bool inverted = false;
};

inline Point vector3(const json::Value &item, const char *key) {
    const auto &v = rig::field(item, key).asArray();
    if (v.size() != 3 || !std::all_of(v.begin(), v.end(), [](const auto &x) {
            return x.isNumber() && std::isfinite(float(x.asDouble()));
        })) throw std::runtime_error(std::string("Invalid mounting vector: ") + key);
    return {float(v[0].asDouble()), float(v[1].asDouble()), float(v[2].asDouble())};
}

inline Point toGltf(const Point &v) { return sm::coords::zUpToYUp(v); }

// Local glTF basis. With the screen viewed head-on +X is right, +Y up, +Z out.
inline Mount mount(const json::Value &item) {
    auto normal = toGltf(vector3(item, "outwardNormalMj"));
    const float length = std::hypot(normal[0], normal[1], normal[2]);
    if (!(length > 0.f)) throw std::runtime_error("Invalid armor normal");
    for (float &v : normal) v /= length;
    const float horizontal = std::hypot(normal[0], normal[2]);
    const Point right = horizontal < .0001f ? Point{1.f, 0.f, 0.f}
        : Point{normal[2] / horizontal, 0.f, -normal[0] / horizontal};
    const Point up{normal[1] * right[2], normal[2] * right[0] - normal[0] * right[2], -normal[1] * right[0]};
    const int id = rig::field(item, "id").asInt(-1);
    const auto &link = rig::field(item, "parentLink").asString();
    if (id < 0 || link.empty()) throw std::runtime_error("Invalid armor mount");
    return {link, unsigned(id), toGltf(vector3(item, "localPosMj")), normal, right, up};
}

inline Mount rearLedMount(const json::Value &item) {
    const auto &link = rig::field(item, "mountLink").asString();
    const auto &pose = rig::field(item, "localPose");
    const float clearance = float(rig::field(item, "clearanceM").asDouble());
    if (link.empty() || !std::isfinite(clearance) || clearance < 0.f)
        throw std::runtime_error("Invalid rear LED mounting point");
    constexpr float pi = 3.14159265358979323846f;
    Point center, angles{};
    if (pose.isNull()) {
        center = vector3(item, "localPosMm");
        for (auto &x : center) x *= .001f;
        angles = {0.f, -std::atan(float(rig::field(item, "tilt").asDouble())), pi};
    } else {
        center = vector3(pose, "xyz");
        if (pose.find("rpyDeg")) angles = vector3(pose, "rpyDeg");
        for (auto &a : angles) a *= pi / 180.f;
    }
    if (rig::field(item, "inverted").asBool()) angles[0] += pi;
    // Columns of Rz(yaw) Ry(pitch) Rx(roll) in the parent link's MJCF basis.
    const float cr = std::cos(angles[0]), sr = std::sin(angles[0]);
    const float cp = std::cos(angles[1]), sp = std::sin(angles[1]);
    const float cy = std::cos(angles[2]), sy = std::sin(angles[2]);
    const Point normal{cy * cp, sy * cp, -sp};
    const Point right{cy * sp * sr - sy * cr, sy * sp * sr + cy * cr, cp * sr};
    const Point up{cy * sp * cr + sy * sr, sy * sp * cr - cy * sr, cp * cr};
    for (int i = 0; i < 3; ++i) center[i] += clearance * normal[i];
    return {link, 0u, toGltf(center), toGltf(normal), toGltf(right), toGltf(up), rig::field(item, "inverted").asBool()};
}
} // namespace render::armor
