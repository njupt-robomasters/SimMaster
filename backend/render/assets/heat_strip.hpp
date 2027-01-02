#pragma once
#include "dart_stickers.hpp"
#include "robot_manifest.hpp"

namespace render::rig {
constexpr int HeatRole = 24;
constexpr float HeatLength = .056f;
using Axis = std::array<float, 3>;

// The two LEDs live on the existing link. The same geometry, UVs and strip axis
// feed Metal, rasterized surfaces and local-space ray hits on D3D12/Vulkan.
template<class Nodes, class Attach>
void addHeatStrip(const Value &profile, const Nodes &nodes, size_t first,
                  std::vector<asset_io::Vertex> &vertices, std::vector<uint32_t> &indices, Attach attach) {
    const auto &mounts = field(profile, "mounts");
    const auto &muzzle = field(mounts, "muzzle");
    const auto *monitor = mounts.find("speedMonitor");
    const auto &mount = monitor ? *monitor : muzzle;
    const auto &pose = field(mount, "localPose");
    const auto &xyz = field(pose, "xyz").asArray();
    const auto &bore = field(field(muzzle, "localPose"), "xyz").asArray();
    const auto &angles = field(pose, "rpyDeg").asArray();
    const auto &name = field(mount, "mountLink").asString();
    const float halfWidth = float(field(mount, "widthM").asDouble(.046)) / 2.f;
    const auto node = std::find_if(nodes.begin() + first, nodes.end(), [&](const auto &n) { return n.name == name; });
    if (node == nodes.end() || xyz.size() != 3 || bore.size() != 3) return;

    constexpr float deg = .01745329252f;
    const bool rotated = angles.size() == 3;
    const float yaw = rotated ? float(angles[2].asDouble()) * deg : float(std::atan2(bore[1].asDouble(), bore[0].asDouble()));
    const float pitch = rotated ? float(angles[1].asDouble()) * deg : 0.f;
    const float roll = rotated ? float(angles[0].asDouble()) * deg : 0.f;
    const float cy = std::cos(yaw), sy = std::sin(yaw), cp = std::cos(pitch), sp = std::sin(pitch);
    const float cr = std::cos(roll), sr = std::sin(roll);
    const Axis forward{cy*cp, -sp, -sy*cp};
    const Axis right{sy*cr - cy*sp*sr, -cp*sr, cy*cr + sy*sp*sr};
    const Axis up{cy*sp*cr + sy*sr, cp*cr, cy*sr - sy*sp*cr};
    Axis start = sm::coords::zUpToYUp(Axis{float(xyz[0].asDouble()), float(xyz[1].asDouble()), float(xyz[2].asDouble())});
    float offset = 0.f;
    for (size_t k = 0; k < 3; ++k) {
        start[k] -= (monitor ? .5f : 1.f) * HeatLength * forward[k];
        offset += start[k] * forward[k];
    }
    const auto base = uint32_t(vertices.size());
    const auto index = uint32_t(indices.size());
    for (float side : {-1.f, 1.f}) {
        const auto begin = uint32_t(vertices.size());
        for (const auto &uv : {std::array<float, 2>{0,0}, {1,0}, {1,1}, {0,1}}) {
            asset_io::Vertex v{};
            v.uv[0] = side < 0 ? 1.f - uv[0] : uv[0];
            v.uv[1] = uv[1];
            for (size_t k = 0; k < 3; ++k) {
                v.normal[k] = right[k] * side;
                v.position[k] = start[k] + v.uv[0]*HeatLength*forward[k] + halfWidth*v.normal[k] + (v.uv[1]-.5f)*.007f*up[k];
            }
            vertices.push_back(v);
        }
        for (uint32_t i : {0u,1u,2u,0u,2u,3u}) indices.push_back(begin+i);
    }
    attach(size_t(node - nodes.begin()), base, index, forward, offset);
}
} // namespace render::rig
