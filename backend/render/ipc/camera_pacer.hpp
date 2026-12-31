#pragma once
#include <chrono>
#include <cstdint>

namespace render {
// Keep one deadline per output. Only a new pose or viewport sequence can
// satisfy it, even when the previous render completed after several periods.
class CameraPacer {
    using Clock = std::chrono::steady_clock;
    Clock::time_point deadline{};
    uint64_t previous = 0;
    int rate = 0;
public:
    void configure(int fps) {
        if (rate != fps) deadline = {};
        rate = fps;
    }
    bool consume(Clock::time_point now, uint64_t sequence) {
        if (!rate || !sequence || sequence == previous || now + std::chrono::microseconds(250) < deadline) return false;
        const auto period = std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double>(1./rate));
        if (deadline == Clock::time_point{} || now >= deadline + period) deadline = now;
        deadline += period;
        previous = sequence;
        return true;
    }
};
} // namespace render
