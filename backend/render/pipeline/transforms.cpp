#include "scene_internal.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <stdexcept>

using namespace Diligent;
using namespace render::scene_detail;
namespace fs = std::filesystem;

namespace render::scene_detail {

Pose cameraPose(const Camera &c) {
    const float sy = std::sin(c.yaw), cy = std::cos(c.yaw);
    const float sp = std::sin(c.pitch), cp = std::cos(c.pitch);
    return {{c.pos[0], c.pos[1], c.pos[2], 0},
            {-cy, 0, sy, 0},
            {-sy * sp, cp, -cy * sp, 0},
            {sy * cp, sp, cy * cp, 0}};
}

InstanceMatrix identityMatrix() {
    InstanceMatrix result{};
    result.data[0][0] = result.data[1][1] = result.data[2][2] = 1.f;
    return result;
}

InstanceMatrix translation(float x, float y, float z) {
    auto m = identityMatrix();
    m.data[0][3] = x;
    m.data[1][3] = y;
    m.data[2][3] = z;
    return m;
}

InstanceMatrix rotationYOrigin(float angle) {
    InstanceMatrix m = identityMatrix();
    const float c = std::cos(angle), s = std::sin(angle);
    m.data[0][0] = c;  m.data[0][2] = s;
    m.data[2][0] = -s; m.data[2][2] = c;
    return m;
}

InstanceMatrix rotationZOrigin(float angle) {
    InstanceMatrix m = identityMatrix();
    const float c = std::cos(angle), s = std::sin(angle);
    m.data[0][0] = c; m.data[0][1] = -s;
    m.data[1][0] = s; m.data[1][1] = c;
    return m;
}

InstanceMatrix rotationXOrigin(float angle) {
    InstanceMatrix m = identityMatrix();
    const float c = std::cos(angle), s = std::sin(angle);
    m.data[1][1] = c; m.data[1][2] = -s;
    m.data[2][1] = s; m.data[2][2] = c;
    return m;
}

InstanceMatrix rotationAxis(Vec pivot, Vec axis, float angle) {
    InstanceMatrix result = identityMatrix();
    const float length = std::hypot(axis[0], axis[1], axis[2]);
    if (length < 1.e-6f) return result;
    for (int i = 0; i < 3; ++i) axis[i] /= length;
    const float c = std::cos(angle), s = std::sin(angle), t = 1.f - c;
    const float x = axis[0], y = axis[1], z = axis[2];
    result.data[0][0] = t * x * x + c;
    result.data[0][1] = t * x * y - s * z;
    result.data[0][2] = t * x * z + s * y;
    result.data[1][0] = t * x * y + s * z;
    result.data[1][1] = t * y * y + c;
    result.data[1][2] = t * y * z - s * x;
    result.data[2][0] = t * x * z - s * y;
    result.data[2][1] = t * y * z + s * x;
    result.data[2][2] = t * z * z + c;
    for (int row = 0; row < 3; ++row)
        result.data[row][3] = pivot[row] - result.data[row][0] * pivot[0] -
                              result.data[row][1] * pivot[1] - result.data[row][2] * pivot[2];
    return result;
}

InstanceMatrix compose(const InstanceMatrix &parent, const InstanceMatrix &local) {
    InstanceMatrix result{};
    for (int row = 0; row < 3; ++row) {
        result.data[row][row] = 0;
        result.data[row][3] = parent.data[row][3];
        for (int col = 0; col < 4; ++col)
            for (int k = 0; k < 3; ++k) result.data[row][col] += parent.data[row][k] * local.data[k][col];
    }
    return result;
}

InstanceMatrix chassisPoseMatrix(const std::array<float, 3> &pos, const std::array<float, 4> &quat) {
    float x = quat[0], y = quat[1], z = quat[2], w = quat[3];
    const float lenSq = x * x + y * y + z * z + w * w;
    if (lenSq > 1e-12f && std::isfinite(lenSq)) {
        const float inv = 1.f / std::sqrt(lenSq);
        x *= inv; y *= inv; z *= inv; w *= inv;
    } else {
        x = y = z = 0.f; w = 1.f;
    }
    const float xx = x * x, yy = y * y, zz = z * z;
    const float xy = x * y, xz = x * z, yz = y * z;
    const float wx = w * x, wy = w * y, wz = w * z;
    InstanceMatrix m{};
    m.data[0][0] = 1.f - 2.f * (yy + zz);
    m.data[0][1] = 2.f * (xy - wz);
    m.data[0][2] = 2.f * (xz + wy);
    m.data[0][3] = pos[0];
    m.data[1][0] = 2.f * (xy + wz);
    m.data[1][1] = 1.f - 2.f * (xx + zz);
    m.data[1][2] = 2.f * (yz - wx);
    m.data[1][3] = pos[1];
    m.data[2][0] = 2.f * (xz - wy);
    m.data[2][1] = 2.f * (yz + wx);
    m.data[2][2] = 1.f - 2.f * (xx + yy);
    m.data[2][3] = pos[2];
    return m;
}

std::array<InstanceMatrix, PropTransformCount> computePropTransforms(const PropState &props, const ArenaAsset &arena) {
    std::array<InstanceMatrix, PropTransformCount> nodes;
    const auto poses = arena.propAssembly.transforms(props);
    for (size_t i = 0; i < nodes.size(); ++i)
        for (unsigned row = 0; row < 3; ++row)
            std::copy_n(poses[i].data[row], 4, nodes[i].data[row]);
    nodes[VenueGroup] = translation(arena.arenaCenterX, 0.f, arena.arenaCenterZ);
    return nodes;
}

void packPropTransforms(const std::array<InstanceMatrix, PropTransformCount> &source,
                        std::array<Vec, 3 * PropTransformCount> &destination) {
    for (unsigned group = 0; group < PropTransformCount; ++group)
        for (unsigned row = 0; row < 3; ++row)
            std::copy_n(source[group].data[row], 4, destination[group * 3 + row].begin());
}

} // namespace render::scene_detail
