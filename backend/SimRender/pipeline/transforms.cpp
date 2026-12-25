#include "scene_internal.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <stdexcept>

using namespace Diligent;
using namespace simrender::scene_detail;
namespace fs = std::filesystem;

namespace simrender::scene_detail {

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

InstanceMatrix chassisPoseMatrix(const std::array<float, 3> &pos, float yaw, float pitch, float roll) {
    InstanceMatrix m = translation(pos[0], pos[1], pos[2]);
    m = compose(m, rotationYOrigin(yaw));
    if (std::abs(pitch) > 1e-6f) m = compose(m, rotationZOrigin(pitch));
    if (std::abs(roll) > 1e-6f) m = compose(m, rotationXOrigin(roll));
    return m;
}

std::vector<RobotRenderState> defaultShowcaseRobots(const ArenaAsset &arena) {
    constexpr float kPi = 3.14159265f;
    RobotRenderState red, blue;
    red.id = "r3"; red.team = 0; red.visible = true; red.unitNumber = 3; red.hp = 200.f; red.maxHp = 200.f; red.showHealthBar = true;
    blue.id = "b3"; blue.team = 1; blue.visible = true; blue.unitNumber = 3; blue.hp = 200.f; blue.maxHp = 200.f; blue.showHealthBar = true;
    if (arena.arenaId == "rmul2027_3v3") {
        red.chassisPos = {4.35f, 0.20f, 2.20f};  red.chassisYaw = kPi;
        blue.chassisPos = {-4.35f, 0.20f, -2.20f}; blue.chassisYaw = 0.f;
    } else if (arena.arenaId == "rmul2027_1v1") {
        red.chassisPos = {1.55f, 0.20f, 1.55f};  red.chassisYaw = kPi;
        blue.chassisPos = {-1.55f, 0.20f, -1.55f}; blue.chassisYaw = 0.f;
    } else if (arena.arenaId == "lab_flat") {
        red.chassisPos = {2.0f, 0.20f, 0.0f};    red.chassisYaw = kPi;
        blue.chassisPos = {-2.0f, 0.20f, 0.0f};  blue.chassisYaw = 0.f;
    } else {
        red.chassisPos = {5.95f, 0.20f, 2.20f};  red.chassisYaw = kPi;
        blue.chassisPos = {-5.95f, 0.20f, -2.20f}; blue.chassisYaw = 0.f;
    }
    return {red, blue};
}

std::array<InstanceMatrix, PropTransformCount> computePropTransforms(const PropState &props, const ArenaAsset &arena) {
    std::array<InstanceMatrix, PropTransformCount> nodes;
    const auto poses = arena.propAssembly.transforms(props);
    for (size_t i = 0; i < nodes.size(); ++i)
        for (unsigned row = 0; row < 3; ++row)
            std::copy_n(poses[i].data[row], 4, nodes[i].data[row]);
    return nodes;
}

void packPropTransforms(const std::array<InstanceMatrix, PropTransformCount> &source,
                        std::array<Vec, 3 * PropTransformCount> &destination) {
    for (unsigned group = 0; group < PropTransformCount; ++group)
        for (unsigned row = 0; row < 3; ++row)
            std::copy_n(source[group].data[row], 4, destination[group * 3 + row].begin());
}

} // namespace simrender::scene_detail
