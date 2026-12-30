#pragma once
#include "frame_state.hpp"
#include "props.hpp"
#include <filesystem>
#include <optional>
#include <string_view>

namespace render {

struct CameraState {
    IndustrialView view;
    float fov = 68.f, nearM = .01f, farM = 300.f;
};

struct FrameState {
    uint32_t epoch = 0, cameraSeq = 0, restingRevision = 0;
    uint64_t simulationNs = 0;
    CameraState main;
    std::optional<CameraState> sensor;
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
    std::filesystem::path root_;
    std::map<std::string, std::vector<std::string>> joints_;
    const std::vector<std::string> &jointsFor(const std::string &profile);
};

bool validAssetId(std::string_view id);
const json::Value &required(const json::Value &obj, const char *key);
const json::Value &field(const json::Value &obj, const char *key);

struct RenderCapabilities {
    bool planarReflections, simulatedRays, hardwareRt;
};

struct ViewSettings : CameraProfile {
    Quality quality;
    int requestedRt = 0, rt = 0, targetFps = 60, delayMs = 0;

    void apply(RenderCapabilities caps) {
        rt = quality.pbr ? requestedRt : 0;
        if (rt >= 2 && !caps.hardwareRt) rt = 1;
        if (rt == 1 && !caps.simulatedRays) rt = 0;
        rays = RaySettings::preset(rt);
    }
};

struct SessionSettings {
    ViewSettings primary, sensor;
    bool preview = false;
    unsigned sensorWidth = 0, sensorHeight = 0;
    int sensorFps = 0;
    void apply(const json::Value &settings, RenderCapabilities caps);
};

} // namespace render
