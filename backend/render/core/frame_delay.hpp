#pragma once
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <vector>

namespace render {

// Capture at readback time. Publish the newest *due* frame, even if the GPU
// skipped a tick. Storage grows only to the high-water mark of the delay.
class FrameDelay {
    using Time = std::chrono::steady_clock::time_point;
    struct Frame {
        Time captured;
        uint64_t stamp = 0;
        std::vector<uint8_t> pixels;
    };
    // 250 ms at the highest supported rate (120 Hz) plus two jitter slots.
    size_t capacity = 32;
    std::vector<Frame> frames;
    size_t head = 0, count = 0;

  public:
    void clear() {
        frames.clear();
        head = count = 0;
    }

    template <class Publish>
    void poll(unsigned rowBytes, int delayMs, Publish publish, Time now) {
        const auto cutoff = now - std::chrono::milliseconds(delayMs);
        while (count && frames[head].captured <= cutoff) {
            const auto &due = frames[head];
            head = (head + 1) % frames.size();
            --count;
            if (!count || frames[head].captured > cutoff) publish(due.pixels.data(), rowBytes, due.stamp);
        }
    }

    template <class Publish>
    void submit(const uint8_t *pixels, unsigned stride, unsigned rowBytes, unsigned height,
                uint64_t stamp, int delayMs, Publish publish, Time now) {
        const size_t frameBytes = static_cast<size_t>(rowBytes) * static_cast<size_t>(height);
        if (!pixels || frameBytes == 0 || stride < rowBytes) return;
        if (frames.empty()) {
            // Keep UHD simulation buffers within 128 MiB.
            capacity = std::clamp<size_t>((size_t{128} << 20) / frameBytes, 2, 32);
            frames.reserve(capacity);
        }
        poll(rowBytes, delayMs, publish, now);
        // Preserve the oldest deadline. Coalesce the newest queued exposure so a
        // client limiting unacknowledged frames always gets the latest stamp.
        if (count == capacity) --count;
        if (count == frames.size()) {
            std::rotate(frames.begin(), frames.begin() + head, frames.end());
            head = 0;
            frames.emplace_back();
        }
        auto &next = frames[(head + count) % frames.size()];
        next.captured = now;
        next.stamp = stamp;
        next.pixels.resize(size_t(rowBytes) * height);
        for (unsigned row = 0; row < height; ++row)
            std::memcpy(next.pixels.data() + size_t(row) * rowBytes, pixels + size_t(row) * stride, rowBytes);
        ++count;
    }
};
} // namespace render
