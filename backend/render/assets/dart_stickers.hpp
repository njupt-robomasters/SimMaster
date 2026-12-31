#pragma once
#include "groups.hpp"
#include <array>
#include <cmath>
#include <cstdint>
#include <vector>

namespace render::asset_io {
struct Vertex {
    float position[3], normal[3], uv[2];
};

// The two dart detectors stay on the moving base crown and fixed outpost
// head. Positions are in the owning joint's glTF coordinates, in metres.
struct DartSticker {
    unsigned joint;
    float x, y, z, nx;
};
inline constexpr DartSticker dartStickers[] = {
    {CrownGroup,            11.58829f, 1.32030f,  .00016f, -.46175f},
    {CrownGroup + 1,       -11.58988f, 1.32030f,  .00016f,  .46175f},
    {OutpostFootGroup,        .07390f, 1.41581f, -.00009f,  .46175f},
    {OutpostFootGroup + 1,    .07390f, 1.41581f, -.00009f,  .46175f},
};
inline constexpr const char *baseDart = "base_dart_sticker.png";
inline constexpr const char *outpostDart = "outpost_dart_sticker.png";

inline void appendDartSticker(const DartSticker &s, std::vector<Vertex> &vertices, std::vector<uint32_t> &indices) {
    constexpr float width = .124f, height = .1144f, lift = .0012f;
    const float len = std::hypot(s.nx, .88701f);
    const float nx = s.nx / len, ny = .88701f / len;
    const float rightZ = nx < 0 ? 1.f : -1.f;
    const auto first = uint32_t(vertices.size());
    for (const auto &uv : {std::array<float, 2>{0, 0}, {1, 0}, {1, 1}, {0, 1}}) {
        const float up = (.5f - uv[1]) * height;
        vertices.push_back({{s.x + lift*nx + up*rightZ*ny, s.y + lift*ny - up*rightZ*nx,
                             s.z + (uv[0] - .5f)*width*rightZ},
                            {nx, ny, 0.f}, {uv[0], uv[1]}});
    }
    for (const auto offset : {0, 2, 1, 0, 3, 2}) indices.push_back(first + offset);
}
} // namespace render::asset_io
