#pragma once
#include <chrono>
#include <cstdint>

namespace render {
// Keep one deadline per output. Viewport frames require a new camera sequence;
// real-time sensor captures pace strictly on steady wall clock with the latest pose.
class CameraPacer {
    using Clock = std::chrono::steady_clock;
    Clock::time_point deadline{};
    uint64_t previous = 0;
    int rate = 0;
    bool advance(Clock::time_point now) {
        if (!rate || now + std::chrono::microseconds(250) < deadline) return false;
        const auto period = std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double>(1./rate));
        if (deadline == Clock::time_point{} || now >= deadline + period) deadline = now;
        deadline += period;
        return true;
    }
public:
    void configure(int fps) {
        if (rate != fps) deadline = {};
        rate = fps;
    }
    bool active() const { return rate > 0; }
    Clock::time_point nextDeadline() const { return deadline; }
    bool consume(Clock::time_point now) { return advance(now); }
    bool consume(Clock::time_point now, uint64_t sequence) {
        if (!sequence || sequence == previous || !advance(now)) return false;
        previous = sequence;
        return true;
    }
};
} // namespace render
