#pragma once
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <vector>

namespace simrender {

// Capture at readback time. Publish the newest *due* frame, even if the GPU
// skipped a tick. Storage grows only to the high-water mark of the delay.
class FrameDelay {
    using Time = std::chrono::steady_clock::time_point;
    struct Frame {
        Time captured;
        std::vector<uint8_t> pixels;
    };
    // 250 ms at the highest supported rate (120 Hz) plus two jitter slots.
    static constexpr size_t capacity = 32;
    std::vector<Frame> frames;
    size_t head = 0, count = 0;

  public:
    void clear() {
        frames.clear();
        head = count = 0;
    }

    template <class Publish>
    void submit(const uint8_t *pixels, unsigned stride, unsigned rowBytes, unsigned height,
                int delayMs, Publish publish, Time now) {
        if (!delayMs) {
            if (!frames.empty()) clear();
            publish(pixels, stride);
            return;
        }
        if (frames.empty()) frames.reserve(capacity);
        const auto cutoff = now - std::chrono::milliseconds(delayMs);
        while (count && frames[head].captured <= cutoff) {
            const auto &due = frames[head];
            head = (head + 1) % frames.size();
            --count;
            if (!count || frames[head].captured > cutoff) publish(due.pixels.data(), rowBytes);
        }
        // Back pressure must not evict the oldest frame before its deadline.
        if (count == capacity) return;
        if (count == frames.size()) {
            std::rotate(frames.begin(), frames.begin() + head, frames.end());
            head = 0;
            frames.emplace_back();
        }
        auto &next = frames[(head + count) % frames.size()];
        next.captured = now;
        next.pixels.resize(size_t(rowBytes) * height);
        for (unsigned row = 0; row < height; ++row)
            std::memcpy(next.pixels.data() + size_t(row) * rowBytes, pixels + size_t(row) * stride, rowBytes);
        ++count;
    }
};
} // namespace simrender
