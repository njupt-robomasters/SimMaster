#pragma once
#include "camera_pacer.hpp"
#include "session_common.hpp"

namespace render {

// A frame is requested by a fresh mount pose. At most two GPU transfers may
// be in flight. If the consumer falls behind, the next pose replaces the old one.
class IndustrialCamera {
  public:
    json::Value configure(platform::GraphicsContext &g, const json::Value &params);
    void pose(const json::Value &params);
    void releaseDevice(platform::GraphicsContext *g = nullptr);
    void tick(platform::GraphicsContext &g, Scene &scene, const PanelState &state, const PropState &props);
    bool enabled() const { return fps > 0; }
    int cadence(const PanelState &state) const {
        return pacer.cadence(Clock::now(), state.effectiveHostedFps(), state.rt >= 2);
    }
    void viewportOverrun() { pacer.backPressure(Clock::now()); }

  private:
    platform::SharedFramebuffer pixels;
    std::unique_ptr<OffscreenTargets> targets;
    Camera camera;
    IndustrialView view;
    CameraProfile profile;
    std::string arena;
    int fps = 0;
    uint32_t revision = 0;
    std::array<uint64_t, 2> slotTimes{};
    uint64_t timestamp = 0;
    bool pending = false;
    CameraPacer pacer;
    std::array<bool, 2> discard{};
};

} // namespace render
