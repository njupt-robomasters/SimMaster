#pragma once
#include "session_common.hpp"
#include "rpc.hpp"

namespace simrender {

class FrameTelemetry {
  public:
    void finish(Clock::time_point frameStart, double renderMs, double readbackMs, platform::FramePacer &pacer,
                int targetFps, platform::SystemMonitor *monitor, unsigned vpW, unsigned vpH, Scene &scene,
                Diligent::IRenderDevice *device, const std::string &backend, bool hwRtSupported, int rt,
                const PropState &props, RpcChannel &rpc);
    void reset() {
        intervalCount = 0;
        intervalHead = 0;
        hasPacedEnd = false;
        hasFpsSample = false;
        telemetryFrames = 0;
        lastTelemetry = Clock::now();
    }

  private:
    Clock::time_point lastTelemetry = Clock::now();
    Clock::time_point lastGpuSample = lastTelemetry - std::chrono::milliseconds(400);
    double cachedGpuProcessPct = -1.0;
    double cachedGpuTotalPct = -1.0;
    double cachedVramUsedMb = -1.0;
    uint32_t telemetryFrames = 0;
    double smoothRenderMs = 8.0;
    double smoothReadbackMs = 1.0;
    double smoothActualFps = 0.0;
    bool hasRenderSample = false;
    bool hasFpsSample = false;
    std::array<double, 120> intervalRing{};
    size_t intervalCount = 0;
    size_t intervalHead = 0;
    Clock::time_point lastPacedEnd = lastTelemetry;
    bool hasPacedEnd = false;
};

} // namespace simrender
