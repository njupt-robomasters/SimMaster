#pragma once
#include "json.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <limits>
#include <stdexcept>
#include <vector>

namespace render::asset_io {
struct FloorPrintPatchBounds {
    float px = 0.f, pz = 0.f, pd = 0.f;
    float minX = 0.f, maxX = 0.f, minZ = 0.f, maxZ = 0.f;
    std::vector<std::array<float, 2>> vertices;
};

inline FloorPrintPatchBounds floorPatchBounds(const json::Array &plane, const json::Array &points) {
    FloorPrintPatchBounds bounds;
    if (plane.size() != 3 || points.empty() || points.size() % 3) throw std::runtime_error("Invalid deck patch");
    const float nx = float(plane[0].asDouble()), nz = float(plane[1].asDouble()), pd = float(plane[2].asDouble());
    bounds.px = nx;
    bounds.pz = nz;
    bounds.pd = pd;
    bounds.minX = std::numeric_limits<float>::max();
    bounds.maxX = std::numeric_limits<float>::lowest();
    bounds.minZ = std::numeric_limits<float>::max();
    bounds.maxZ = std::numeric_limits<float>::lowest();
    bounds.vertices.reserve(points.size());
    for (const auto &point : points) {
        const auto &xz = point.asArray();
        if (xz.size() != 2) throw std::runtime_error("Invalid deck coordinate");
        const float x = float(xz[0].asDouble()), z = float(xz[1].asDouble());
        bounds.minX = std::min(bounds.minX, x);
        bounds.maxX = std::max(bounds.maxX, x);
        bounds.minZ = std::min(bounds.minZ, z);
        bounds.maxZ = std::max(bounds.maxZ, z);
        bounds.vertices.push_back({x, z});
    }
    bounds.minX -= 0.02f;
    bounds.maxX += 0.02f;
    bounds.minZ -= 0.02f;
    bounds.maxZ += 0.02f;
    return bounds;
}

inline bool pointInTriangle2D(float px, float pz, float ax, float az, float bx, float bz, float cx, float cz) {
    const float v0x = cx - ax, v0z = cz - az;
    const float v1x = bx - ax, v1z = bz - az;
    const float v2x = px - ax, v2z = pz - az;
    const float d00 = v0x * v0x + v0z * v0z;
    const float d01 = v0x * v1x + v0z * v1z;
    const float d02 = v0x * v2x + v0z * v2z;
    const float d11 = v1x * v1x + v1z * v1z;
    const float d12 = v1x * v2x + v1z * v2z;
    const float denom = d00 * d11 - d01 * d01;
    if (std::abs(denom) < 1e-12f) return false;
    const float inv = 1.f / denom;
    const float u = (d11 * d02 - d01 * d12) * inv;
    const float v = (d00 * d12 - d01 * d02) * inv;
    return u >= -0.02f && v >= -0.02f && (u + v) <= 1.02f;
}

inline bool overlapsFloorPrint(const std::vector<FloorPrintPatchBounds> &patches,
                               const float a[3], const float b[3], const float c[3]) {
    const float mx = (a[0] + b[0] + c[0]) * (1.f / 3.f);
    const float mz = (a[2] + b[2] + c[2]) * (1.f / 3.f);
    // Covers 14-bit quantization rounding below the plane (-1.2 mm) and the 4.82 mm raised shield markings.
    constexpr float kPlaneBelow = -0.0012f;
    constexpr float kPlaneAbove = 0.0052f;
    for (const auto &patch : patches) {
        if (mx < patch.minX || mx > patch.maxX || mz < patch.minZ || mz > patch.maxZ) continue;
        const float da = a[1] - (patch.pd - patch.px * a[0] - patch.pz * a[2]);
        if (da < kPlaneBelow || da > kPlaneAbove) continue;
        const float db = b[1] - (patch.pd - patch.px * b[0] - patch.pz * b[2]);
        if (db < kPlaneBelow || db > kPlaneAbove) continue;
        const float dc = c[1] - (patch.pd - patch.px * c[0] - patch.pz * c[2]);
        if (dc < kPlaneBelow || dc > kPlaneAbove) continue;
        for (size_t k = 0; k + 2 < patch.vertices.size(); k += 3) {
            if (pointInTriangle2D(mx, mz,
                                  patch.vertices[k][0], patch.vertices[k][1],
                                  patch.vertices[k + 1][0], patch.vertices[k + 1][1],
                                  patch.vertices[k + 2][0], patch.vertices[k + 2][1]))
                return true;
        }
    }
    return false;
}

} // namespace render::asset_io
