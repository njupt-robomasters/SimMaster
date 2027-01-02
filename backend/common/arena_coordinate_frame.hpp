#pragma once
#include <array>
#include <cmath>
#include <string_view>

namespace sm::coords {

// Shared single source of truth for SimMaster Engine (C++20) and Native Renderer (C++17).
// Mirror of `web/src/contracts/ArenaCoordinateFrame.ts` -- keep both in sync.
//
// World Z-up (Physics / Logic / Referee / Network):
// - Competition arenas (`rmuc2027_7v7`, `rmul2027_3v3`, `rmul2027_1v1`):
//   Red bottom-left `(0, 0, 0)`, `+X` Red -> Blue (`[0, widthX]`), `+Y` North (`[0, depthY]`), `+Z` Up.
//   Matches the official 2027 RoboMaster referee coordinate system (`0x0203` / `0x020B`) directly.
// - Lab flat arena (`lab_flat`):
//   Origin centered at `(0, 0, 0)`, `+X` Red -> Blue, `+Y` North, `+Z` Up.
//
// glTF Y-up (`x_gl = x_w`, `y_gl = z_w`, `z_gl = -y_w`):
// - Competition arenas span `x_gl in [0, widthX]`, `z_gl in [-depthY, 0]`,
//   centered at `(widthX / 2, 0, -depthY / 2)`.

enum class ArenaOriginMode {
    RedBottomLeft,
    Center,
};

struct ArenaBounds2D {
    float minX;
    float maxX;
    float minY;
    float maxY;
};

struct ArenaCoordinateFrame {
    std::string_view arenaId;
    ArenaOriginMode originMode;
    float widthX;
    float depthY;
    float halfWidthX;
    float halfDepthY;
    float wallMarginM;
    bool infinite;
    ArenaBounds2D bounds;
    ArenaBounds2D playableBounds;
    std::array<float, 3> centerZUp;
    std::array<float, 3> centerYUp;
};

inline constexpr double kPi = 3.14159265358979323846;
inline constexpr double kRadToDeg = 180.0 / kPi;
inline constexpr double kDegToRad = kPi / 180.0;

// Sole Z-up (MuJoCo/World) -> Y-up (glTF/DirectX/Metal) basis conversion: (x, y, z) -> (x, z, -y).
inline constexpr std::array<float, 3> zUpToYUp(const std::array<float, 3> &v) {
    return {v[0], v[2], v[1] == 0.f ? 0.f : -v[1]};
}

inline constexpr std::array<double, 3> zUpToYUp(const std::array<double, 3> &v) {
    return {v[0], v[2], v[1] == 0.0 ? 0.0 : -v[1]};
}

// Sole Y-up (glTF) -> Z-up (MuJoCo/World) basis conversion: (x, y, z) -> (x, -z, y).
inline constexpr std::array<float, 3> yUpToZUp(const std::array<float, 3> &v) {
    return {v[0], v[2] == 0.f ? 0.f : -v[2], v[1]};
}

inline constexpr std::array<double, 3> yUpToZUp(const std::array<double, 3> &v) {
    return {v[0], v[2] == 0.0 ? 0.0 : -v[2], v[1]};
}

// Convert MJCF quaternion in (w, x, y, z) order from Z-up to Y-up (w, x, z, -y).
inline constexpr std::array<float, 4> quatZUpWxyzToYUpWxyz(const std::array<float, 4> &q) {
    return {q[0], q[1], q[3], q[2] == 0.f ? 0.f : -q[2]};
}

// Convert quaternion in (x, y, z, w) order from Z-up to Y-up (x, z, -y, w).
inline constexpr std::array<float, 4> quatZUpXyzwToYUpXyzw(const std::array<float, 4> &q) {
    return {q[0], q[2], q[1] == 0.f ? 0.f : -q[1], q[3]};
}

inline constexpr ArenaCoordinateFrame makeArenaCoordinateFrame(
    std::string_view arenaId,
    ArenaOriginMode originMode,
    float widthX,
    float depthY,
    float wallMarginM,
    bool infinite) {
    const float hw = widthX * 0.5f;
    const float hd = depthY * 0.5f;
    const ArenaBounds2D bounds = originMode == ArenaOriginMode::RedBottomLeft
        ? ArenaBounds2D{0.f, widthX, 0.f, depthY}
        : ArenaBounds2D{-hw, hw, -hd, hd};
    const ArenaBounds2D playable{
        bounds.minX + wallMarginM,
        bounds.maxX - wallMarginM,
        bounds.minY + wallMarginM,
        bounds.maxY - wallMarginM,
    };
    const float cx = (bounds.minX + bounds.maxX) * 0.5f;
    const float cy = (bounds.minY + bounds.maxY) * 0.5f;
    const std::array<float, 3> centerZ{cx, cy, 0.f};
    return {
        arenaId,
        originMode,
        widthX,
        depthY,
        hw,
        hd,
        wallMarginM,
        infinite,
        bounds,
        playable,
        centerZ,
        zUpToYUp(centerZ),
    };
}

inline constexpr ArenaCoordinateFrame kRmuc2027_7v7 =
    makeArenaCoordinateFrame("rmuc2027_7v7", ArenaOriginMode::RedBottomLeft, 28.f, 15.f, 0.06f, false);
inline constexpr ArenaCoordinateFrame kRmul2027_3v3 =
    makeArenaCoordinateFrame("rmul2027_3v3", ArenaOriginMode::RedBottomLeft, 12.f, 8.f, 0.06f, false);
inline constexpr ArenaCoordinateFrame kRmul2027_1v1 =
    makeArenaCoordinateFrame("rmul2027_1v1", ArenaOriginMode::RedBottomLeft, 5.f, 5.f, 0.06f, false);
inline constexpr ArenaCoordinateFrame kLabFlat =
    makeArenaCoordinateFrame("lab_flat", ArenaOriginMode::Center, 32.f, 32.f, 0.5f, true);

inline constexpr bool isKnownArenaId(std::string_view arenaId) {
    return arenaId == "rmuc2027_7v7" || arenaId == "rmul2027_3v3" ||
           arenaId == "rmul2027_1v1" || arenaId == "lab_flat";
}

inline constexpr ArenaCoordinateFrame getArenaCoordinateFrame(std::string_view arenaId) {
    if (arenaId == "rmuc2027_7v7") return kRmuc2027_7v7;
    if (arenaId == "rmul2027_3v3") return kRmul2027_3v3;
    if (arenaId == "rmul2027_1v1") return kRmul2027_1v1;
    return kLabFlat;
}

// Unified official 2027 RoboMaster 0x0203 muzzle heading angle in [0, 360) degrees:
// North (+Y, yaw=+pi/2) -> 0 deg; East (+X Red->Blue, yaw=0) -> 90 deg;
// South (-Y, yaw=-pi/2) -> 180 deg; West (-X Blue->Red, yaw=pi) -> 270 deg.
inline double worldYawRadToRefereeHeadingDeg(double yawRad) {
    double deg = std::fmod(90.0 - yawRad * kRadToDeg, 360.0);
    if (deg < 0.0) deg += 360.0;
    if (deg >= 360.0 || deg == 0.0) return 0.0;
    return deg;
}

inline double refereeHeadingDegToWorldYawRad(double angleDeg) {
    double rad = std::fmod((90.0 - angleDeg) * kDegToRad + kPi, 2.0 * kPi);
    if (rad < 0.0) rad += 2.0 * kPi;
    rad -= kPi;
    if (rad <= -kPi) rad += 2.0 * kPi;
    return rad == 0.0 ? 0.0 : rad;
}

// Direct 0x0203/0x020B world position passthrough (no center offset or mirror flip).
inline std::array<float, 2> worldPosToReferee0x0203(double x, double y) {
    return {static_cast<float>(x), static_cast<float>(y)};
}

} // namespace sm::coords
