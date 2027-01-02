#include "telemetry.hpp"
#include <algorithm>

namespace render {
void FrameTelemetry::finish(Clock::time_point start, IHostedRenderer &renderer, RpcChannel &rpc) {
    const auto now = Clock::now();
    const auto period = std::chrono::duration<double, std::milli>(now - previous).count();
    previous = now;
    if (period > 500. || !window.time_since_epoch().count()) {
        window = now;
        count = 0;
        workMs = 0;
        return;
    }
    intervals[count++] = period;
    workMs += std::chrono::duration<double, std::milli>(now - start).count();
    const auto elapsed = std::chrono::duration<double>(now - window).count();
    if (elapsed < .5 && count < intervals.size()) return;
    std::sort(intervals.begin(), intervals.begin() + count);
    const auto p99 = intervals[(count - 1) * 99 / 100];
    const double safeElapsed = std::max(elapsed, 1.e-6);
    json::Object stats{{"fps", count / safeElapsed}, {"renderWorkMs", workMs / count},
                       {"frameIntervalP95Ms", intervals[(count - 1) * 95 / 100]},
                       {"frameIntervalP99Ms", p99}, {"onePercentLowFps", 1000. / std::max(p99, .1)}};
    const auto load = renderer.loadSample();
    if (!load.stale && load.processGpu >= 0) stats["gpuUtilizationPct"] = load.processGpu;
    if (!load.stale && load.vramUsedMb >= 0) stats["vramUsedMb"] = load.vramUsedMb;
    if (!rpc.sendNotification("frame.stats", std::move(stats))) throw RenderPeerClosed{};
    count = 0;
    workMs = 0;
    window = now;
}
} // namespace render
