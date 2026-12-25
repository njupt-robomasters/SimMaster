#include "telemetry.hpp"
#include <algorithm>
#include <cmath>

namespace simrender {

void FrameTelemetry::finish(Clock::time_point frameStart, double renderMs, double readbackMs, platform::FramePacer &pacer,
                int targetFps, platform::SystemMonitor *monitor, unsigned vpW, unsigned vpH, Scene &scene,
                Diligent::IRenderDevice *device, const std::string &backend, bool hwRtSupported, int rt,
                const PropState &props, RpcChannel &rpc) {
    smoothRenderMs = hasRenderSample ? (smoothRenderMs * 0.85 + renderMs * 0.15) : renderMs;
    smoothReadbackMs = hasRenderSample ? (smoothReadbackMs * 0.85 + readbackMs * 0.15) : readbackMs;
    hasRenderSample = true;
    ++telemetryFrames;

    const int paceTarget = targetFps > 0 ? targetFps : 0;
    if (paceTarget > 0) pacer.wait(frameStart, paceTarget);

    const auto now = Clock::now();
    if (hasPacedEnd) {
        const double dtMs = std::chrono::duration<double, std::milli>(now - lastPacedEnd).count();
        if (dtMs > 0.1 && dtMs < 500.0) {
            intervalRing[intervalHead] = dtMs;
            intervalHead = (intervalHead + 1) % intervalRing.size();
            if (intervalCount < intervalRing.size()) ++intervalCount;
        }
    }
    lastPacedEnd = now;
    hasPacedEnd = true;

    if (monitor && now - lastGpuSample >= std::chrono::milliseconds(350)) {
        const auto load = monitor->read();
        cachedGpuProcessPct = load.processGpu;
        cachedGpuTotalPct = load.totalGpu;
        cachedVramUsedMb = load.vramUsedMb;
        lastGpuSample = now;
    }
    const double windowSec = std::chrono::duration<double>(now - lastTelemetry).count();
    if (windowSec >= 0.25 && telemetryFrames > 0) {
        const double instFps = double(telemetryFrames) / windowSec;
        smoothActualFps = hasFpsSample ? (smoothActualFps * 0.72 + instFps * 0.28) : instFps;
        hasFpsSample = true;
        telemetryFrames = 0;
        lastTelemetry = now;

        double meanMs = smoothActualFps > 0.1 ? (1000.0 / smoothActualFps) : 16.67;
        double p95Ms = meanMs;
        double p99Ms = meanMs;
        double onePctLowFps = smoothActualFps;
        if (intervalCount >= 4) {
            std::vector<double> sorted(intervalRing.begin(), intervalRing.begin() + intervalCount);
            std::sort(sorted.begin(), sorted.end());
            double sum = 0.0;
            for (double v : sorted) sum += v;
            meanMs = sum / static_cast<double>(sorted.size());
            const size_t i95 = std::min(sorted.size() - 1, static_cast<size_t>(std::floor(double(sorted.size() - 1) * 0.95)));
            const size_t i99 = std::min(sorted.size() - 1, static_cast<size_t>(std::floor(double(sorted.size() - 1) * 0.99)));
            p95Ms = sorted[i95];
            p99Ms = sorted[i99];
            onePctLowFps = 1000.0 / std::max(p99Ms, 0.1);
        }

        json::Object t;
        t["fps"] = smoothActualFps;
        t["presentFps"] = meanMs > 0.1 ? (1000.0 / meanMs) : smoothActualFps;
        t["frameIntervalMeanMs"] = meanMs;
        t["frameIntervalP95Ms"] = p95Ms;
        t["frameIntervalP99Ms"] = p99Ms;
        t["onePercentLowFps"] = onePctLowFps;
        t["renderMs"] = smoothRenderMs;
        t["readbackMs"] = smoothReadbackMs;
        t["frameTimeMs"] = smoothRenderMs;
        t["renderWidth"] = vpW;
        t["renderHeight"] = vpH;
        t["triangleCount"] = static_cast<uint64_t>(scene.triangleCount());
        t["bvhTriangleCount"] = static_cast<uint64_t>(scene.rayTriangleCount());
        t["renderer"] = std::string(device->GetAdapterInfo().Description);
        t["backend"] = backend;
        t["hwRtCapable"] = hwRtSupported;
        t["effectiveRtMode"] = rt;
        t["gpuProcessPct"] = cachedGpuProcessPct;
        t["gpuTotalPct"] = cachedGpuTotalPct;
        t["vramUsedMb"] = cachedVramUsedMb;
        t["arenaId"] = scene.arenaId();
        t["hasProps"] = scene.hasOfficialProps();
        t["props"] = props.toJson();
        rpc.sendNotification("render.telemetry", json::Value(std::move(t)));
    }
}

} // namespace simrender
