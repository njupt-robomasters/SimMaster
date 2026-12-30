#include "transport.hpp"
#include <stdexcept>

namespace {
class Sink final : public render::IFrameTransport {
  public:
    uint64_t seen = 0;
    void publish(const uint8_t *, unsigned, uint64_t stamp) override { seen = stamp; }
    render::json::Value descriptor() const override { return {}; }
};
}

int main() {
    auto sink = std::make_shared<Sink>();
    render::PendingFrame stale(sink, 7);
    sink->invalidate();
    render::PendingFrame current(sink, 8);
    current.complete(nullptr, 0);
    stale.complete(nullptr, 0);
    if (sink->seen != 8) throw std::runtime_error("An old GPU completion replaced a newer frame");

    render::FrameDelay delayed;
    const uint8_t pixels[4]{1, 2, 3, 4};
    const auto start = std::chrono::steady_clock::now();
    auto publish = [&](const uint8_t *p, unsigned stride, uint64_t stamp) { sink->publish(p, stride, stamp); };
    delayed.submit(pixels, 4, 4, 1, 9, 25, publish, start);
    if (sink->seen != 8) throw std::runtime_error("Published before deadline");
    delayed.poll(4, 25, publish, start + std::chrono::milliseconds(26));
    if (sink->seen != 9) throw std::runtime_error("Delay lost the camera stamp");
    delayed.submit(pixels, 4, 4, 1, 10, 25, publish, start);
    delayed.clear();
    delayed.poll(4, 25, publish, start + std::chrono::milliseconds(26));
    if (sink->seen != 9) throw std::runtime_error("Frame from a previous arena escaped delayed queue");
    for (uint64_t i = 0; i < 40; ++i)
        delayed.submit(pixels, 4, 4, 1, 20 + i, 250, publish, start + std::chrono::milliseconds(i));
    delayed.poll(4, 250, publish, start + std::chrono::milliseconds(250));
    if (sink->seen != 20) throw std::runtime_error("Back pressure evicted the first pending exposure");
    delayed.poll(4, 250, publish, start + std::chrono::milliseconds(300));
    if (sink->seen != 59) throw std::runtime_error("Back pressure stranded the latest camera sequence");
}
