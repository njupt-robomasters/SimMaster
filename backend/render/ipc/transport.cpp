#include "transport.hpp"
#include <array>
#include <cstring>
#include <random>

namespace render {
namespace {
class ViewportTransport final : public IFrameTransport {
    unsigned row_, height_;
    FrameDelay video_;
    int delayMs_ = 0;
    bool first_ = true;
    std::unique_ptr<IFrameTransport> output_;
    auto deliver() {
        return [this](const uint8_t *data, unsigned stride, uint64_t stamp) { output_->publish(data, stride, stamp); };
    }
  public:
    ViewportTransport(unsigned w, unsigned h, std::unique_ptr<IFrameTransport> output)
        : row_(w * 4), height_(h), output_(std::move(output)) {}
    json::Value descriptor() const override { return output_->descriptor(); }
    void invalidate() override {
        IFrameTransport::invalidate();
        first_ = true;
        video_.clear();
    }
    void setDelay(int ms) override {
        if (ms == delayMs_) return;
        delayMs_ = ms;
        // Preserve in-flight acknowledgements when the user changes the camera delay.
        video_.poll(row_, delayMs_, deliver(), std::chrono::steady_clock::now());
        if (!delayMs_) video_.clear();
    }
    void poll() override {
        if (delayMs_) video_.poll(row_, delayMs_, deliver(), std::chrono::steady_clock::now());
    }
    void publish(const uint8_t *data, unsigned stride, uint64_t stamp) override {
        if (first_ || !delayMs_) {
            first_ = false;
            return output_->publish(data, stride, stamp);
        }
        video_.submit(data, stride, row_, height_, stamp, delayMs_, deliver(), std::chrono::steady_clock::now());
    }
};

class ShmTransport final : public IFrameTransport {
    platform::SharedFramebuffer shm_;
  public:
    ShmTransport(unsigned width, unsigned height) {
        // Darwin limits POSIX SHM names to 31 bytes, including the slash.
        std::random_device source;
        std::string name = "simmaster_fb_";
        for (int i = 0; i < 2; ++i) {
            const uint32_t value = source();
            for (int digit = 0; digit < 8; ++digit) name += "0123456789abcdef"[(value >> (digit * 4)) & 15];
        }
        if (!shm_.create(name, width, height)) throw std::runtime_error("Cannot allocate SMFB");
    }
    void publish(const uint8_t *bgra, unsigned stride, uint64_t stamp) override {
        shm_.publishFrame(bgra, stride, false, stamp);
    }
    json::Value descriptor() const override {
        return json::Object{{"kind", "shm"}, {"name", shm_.name()}, {"width", shm_.width()}, {"height", shm_.height()},
                            {"slotBytes", shm_.slotBytes()}, {"format", "BGRA8"}, {"stride", shm_.stride()}};
    }
};

class StreamTransport final : public IFrameTransport {
    RpcChannel &rpc_;
    unsigned width_, height_, sequence_ = 0;
    bool sensor_;
    std::vector<uint8_t> scratch_;
  public:
    StreamTransport(RpcChannel &rpc, unsigned w, unsigned h, bool sensor)
        : rpc_(rpc), width_(w), height_(h), sensor_(sensor) {}
    void publish(const uint8_t *bgra, unsigned stride, uint64_t stamp) override {
        const unsigned row = width_ * 4, length = row * height_;
        const uint8_t *pixels = bgra;
        if (sensor_ || stride != row) {
            scratch_.resize(length);
            for (unsigned y = 0; y < height_; ++y) {
                const auto *src = bgra + y * stride;
                auto *dst = scratch_.data() + y * row;
                if (!sensor_) std::memcpy(dst, src, row);
                else for (unsigned i = 0; i < row; i += 4) {
                    dst[i] = src[i+2]; dst[i+1] = src[i+1]; dst[i+2] = src[i]; dst[i+3] = 255;
                }
            }
            pixels = scratch_.data();
        }
        const uint32_t header[] = {
            sensor_ ? 0x534d4943u : 0x534d4642u, sensor_ ? 3u : 2u, width_, height_,
            uint32_t(stamp), uint32_t(stamp >> 32), ++sequence_, length
        };
        if (!rpc_.sendBinary(header, sizeof(header), pixels, length))
            throw std::runtime_error("Render stream closed");
    }
    json::Value descriptor() const override {
        return json::Object{{"kind", "ws"}, {"width", width_}, {"height", height_}, {"format", sensor_ ? "RGBA8" : "BGRA8"}};
    }
};
} // namespace

std::unique_ptr<IFrameTransport> makeTransport(RpcChannel &rpc, FrameTransport kind, unsigned w, unsigned h) {
    std::unique_ptr<IFrameTransport> output;
    if (kind == FrameTransport::SharedMemory) output = std::make_unique<ShmTransport>(w, h);
    else if (kind == FrameTransport::WebSocket) output = std::make_unique<StreamTransport>(rpc, w, h, false);
    else throw std::invalid_argument("Unsupported transport");
    return std::make_unique<ViewportTransport>(w, h, std::move(output));
}
std::unique_ptr<IFrameTransport> makeSensorTransport(RpcChannel &rpc, unsigned w, unsigned h) {
    return std::make_unique<StreamTransport>(rpc, w, h, true);
}

} // namespace render
