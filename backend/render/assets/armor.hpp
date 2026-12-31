#pragma once
#include "frame_state.hpp"
#include "robot_manifest.hpp"
#include <array>
#include <cmath>

namespace render::armor {
inline constexpr int Robot = 21, Base = 22, Outpost = 23;
inline constexpr int BaseTile = 5, OutpostTile = 6;
inline constexpr float Width = .115f, Height = .100f;
inline constexpr std::array<float, 4> Black{.005f, .006f, .009f, 1.f};
inline constexpr const char *Atlas = "textures/armor-matrix.png";
inline constexpr const char *Module = "textures/armor-module.glb";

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
};

// Local glTF basis. With the screen viewed head-on +X is right, +Y up, +Z out.
inline Mount mount(const json::Value &item) {
    const auto point = [&](const char *key) -> Point {
        const auto &v = rig::field(item, key).asArray();
        if (v.size() != 3 || !std::all_of(v.begin(), v.end(), [](const auto &x) {
                return x.isNumber() && std::isfinite(float(x.asDouble()));
            })) throw std::runtime_error(std::string("Invalid armor vector: ") + key);
        return {float(v[0].asDouble()), float(v[2].asDouble()), -float(v[1].asDouble())};
    };
    auto normal = point("outwardNormalMj");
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
    return {link, unsigned(id), point("localPosMj"), normal, right, up};
}
} // namespace render::armor
