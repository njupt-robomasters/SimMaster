#pragma once

#include <algorithm>
#include <chrono>

namespace render {

// Pose delivery, camera rendering and viewport presentation run at distinct rates.
// Keep one deadline, not a queue of missed exposures.
class CameraPacer {
    using Clock = std::chrono::steady_clock;
    using Time = Clock::time_point;

  public:
    void configure(int rate) {
        *this = {};
        requested = rate;
    }

    void pose(Time now) { lastPose = now; }

    int cadence(Time now, int viewportFps, bool hardwareRt) const {
        if (!active(now)) return viewportFps;
        const int fps = limit(now, hardwareRt);
        return ((fps + viewportFps - 1) / viewportFps) * viewportFps;
    }

    void backPressure(Time now) { recoverAt = now + std::chrono::milliseconds(500); }

    bool consume(Time now, bool hardwareRt) {
        if (!active(now)) return false;
        const int fps = limit(now, hardwareRt);
        const auto period = std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double>(1.0 / fps));
        if (fps != previousRate) {
            previousRate = fps;
            deadline = lastFrame == Time{} ? now : lastFrame + period;
        }
        // Allow sub-millisecond scheduler jitter without halving the capture rate.
        if (now + std::chrono::microseconds(500) < deadline) return false;
        lastFrame = now;
        if (now >= deadline + period) deadline = now;
        deadline += period;
        return true;
    }

  private:
    bool active(Time now) const {
        return requested > 0 && lastPose != Time{} && now - lastPose <= std::chrono::milliseconds(250);
    }

    int limit(Time now, bool hardwareRt) const {
        if (now < recoverAt) return std::min(requested, 30);
        return hardwareRt ? std::min(requested, 60) : requested;
    }

    int requested = 0, previousRate = 0;
    Time lastPose{}, lastFrame{}, deadline{}, recoverAt{};
};

} // namespace render
