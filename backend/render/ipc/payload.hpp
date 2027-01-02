#pragma once
#include "frame_state.hpp"
#include "props.hpp"
#include <cmath>
#include <filesystem>
#include <functional>
#include <map>
#include <optional>
#include <string_view>
#include <unordered_map>

namespace render {

// Sole Z-up -> Y-up coordinate conversion shared by SRF2 decode and USB camera pose.
inline std::array<float, 3> zUpToYUp(const std::array<float, 3> &xyz) {
    return {xyz[0], xyz[2], -xyz[1]};
}

// Builds a normalized orthonormal right-handed camera basis. Returns false on NaN/Inf/degenerate vectors.
inline bool makeCameraBasis(const std::array<float, 3> &eye, const std::array<float, 3> &forwardRaw,
                            const std::array<float, 3> &upRaw, IndustrialView &out) {
    auto finite3 = [](const std::array<float, 3> &v) {
        return std::isfinite(v[0]) && std::isfinite(v[1]) && std::isfinite(v[2]);
    };
    auto normalize3 = [](std::array<float, 3> v) -> std::optional<std::array<float, 3>> {
        const float len = std::hypot(v[0], v[1], v[2]);
        if (!(len > 1.e-6f) || !std::isfinite(len)) return std::nullopt;
        return std::array<float, 3>{v[0] / len, v[1] / len, v[2] / len};
    };
    auto cross3 = [](const std::array<float, 3> &a, const std::array<float, 3> &b) {
        return std::array<float, 3>{a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]};
    };
    if (!finite3(eye) || !finite3(forwardRaw) || !finite3(upRaw)) return false;
    const auto fwd = normalize3(forwardRaw);
    if (!fwd) return false;
    const auto right = normalize3(cross3(*fwd, upRaw));
    if (!right) return false;
    const auto up = normalize3(cross3(*right, *fwd));
    if (!up) return false;
    out.eye = eye;
    out.forward = *fwd;
    out.right = *right;
    out.up = *up;
    return true;
}

struct CameraState {
    IndustrialView view;
    float fov = 68.f, nearM = .01f, farM = 300.f;
};

struct FrameState {
    uint32_t epoch = 0, cameraSeq = 0, restingRevision = 0;
    uint64_t simulationNs = 0;
    uint64_t sensorSampleNs = 0;
    CameraState main;
    std::optional<CameraState> sensor;
    std::optional<CameraState> usbSensor;
    std::vector<RobotRenderState> robots;
    std::vector<ProjectileRenderState> flying, resting;
    PropState props;
    uint64_t stamp() const { return (uint64_t(epoch) << 32) | cameraSeq; }
};

class FrameDecoder {
  public:
    explicit FrameDecoder(std::filesystem::path root) : root_(std::move(root)) {}
    void decode(std::string_view payload, uint32_t epoch, FrameState &state);

  private:
    struct ProfileJoints {
        std::vector<std::string> names;
        std::map<std::string, size_t, std::less<>> index;
        std::vector<size_t> yawIndices;
        std::vector<size_t> pitchIndices;
    };
    std::filesystem::path root_;
    std::unordered_map<std::string, ProfileJoints> joints_;
    const ProfileJoints &jointsFor(const std::string &profile);
};

bool validAssetId(std::string_view id);
const json::Value &required(const json::Value &obj, const char *key);
const json::Value &field(const json::Value &obj, const char *key);

struct RenderCapabilities {
    bool planarReflections, hardwareRt;
};

struct ViewSettings : CameraProfile {
    Quality quality;
    int requestedRt = 0, rt = 0, targetFps = 60, delayMs = 0;

    void apply(RenderCapabilities caps) {
        rt = quality.pbr && caps.hardwareRt ? requestedRt : 0;
        rays = RaySettings::preset(rt);
    }
};

struct SessionSettings {
    ViewSettings primary, sensor;
    bool preview = false;
    int sensorFps = 0;
    void apply(const json::Value &settings, RenderCapabilities caps);
};

} // namespace render
