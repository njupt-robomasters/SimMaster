#include "transport.hpp"
#include "camera_link.hpp"
#include "video/stream.hpp"
#if defined(_M_X64) || defined(__x86_64__)
#include <tmmintrin.h>
#endif
#include <array>
#include <algorithm>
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
        output_->poll();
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
    std::vector<uint8_t> scratch_;
  public:
    StreamTransport(RpcChannel &rpc, unsigned w, unsigned h) : rpc_(rpc), width_(w), height_(h) {}
    void publish(const uint8_t *bgra, unsigned stride, uint64_t stamp) override {
        const unsigned row = width_ * 4, length = row * height_;
        const uint8_t *pixels = bgra;
        if (stride != row) {
            scratch_.resize(length);
            for (unsigned y = 0; y < height_; ++y) {
                const auto *src = bgra + y * stride;
                auto *dst = scratch_.data() + y * row;
                std::memcpy(dst, src, row);
            }
            pixels = scratch_.data();
        }
        const uint32_t header[] = {
            0x534d4642u, 2u, width_, height_,
            uint32_t(stamp), uint32_t(stamp >> 32), ++sequence_, length
        };
        if (!rpc_.sendBinary(header, sizeof(header), pixels, length))
            throw RenderPeerClosed{};
    }
    json::Value descriptor() const override {
        return json::Object{{"kind", "ws"}, {"width", width_}, {"height", height_}, {"format", "BGRA8"}};
    }
};

#if defined(__GNUC__) && defined(__x86_64__)
__attribute__((target("ssse3")))
#endif
void bayerRow(const uint8_t *source, uint8_t *dest, unsigned width, unsigned odd) {
    unsigned x = 0;
#if defined(_M_X64) || defined(__x86_64__)
    const auto mask = odd ? _mm_setr_epi8(1,4,9,12,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1)
                          : _mm_setr_epi8(2,5,10,13,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1);
    for (; x+4<=width; x+=4) {
        auto pixels = _mm_loadu_si128(reinterpret_cast<const __m128i *>(source+4*x));
        auto value = _mm_cvtsi128_si32(_mm_shuffle_epi8(pixels,mask));
        std::memcpy(dest+x,&value,4);
    }
#endif
    for (; x<width; ++x) dest[x] = source[4*x+2-odd-(x&1)];
}
class CameraTransport final : public IFrameTransport {
    std::shared_ptr<sm::CameraMapping> mapping;
    const unsigned width, height;
public:
    CameraTransport(std::shared_ptr<sm::CameraMapping> map, unsigned w, unsigned h)
        : mapping(std::move(map)), width(w), height(h) {}
    json::Value descriptor() const override { return {}; }
    void publish(const uint8_t *bgra, unsigned stride, uint64_t stamp) override {
        auto link = mapping->get<sm::CameraLink>();
        const auto config = link->control.read();
        if (!config.fps || width != config.width || height != config.height) return;
        int index = link->reserve();
        if (index<0) return;
        auto &slot = link->slots[index];
        slot.sampleNs = stamp;
        slot.width = width;
        slot.height = height;
        slot.bayer = config.bayer;
        for (unsigned y=0; y<height; ++y) {
            const auto *src = bgra+y*stride;
            if (config.bayer) bayerRow(src,slot.pixels+y*width,width,y&1);
            else std::memcpy(slot.pixels+4*y*width,src,4*width);
        }
        link->commit(index);
    }
};
} // namespace

std::unique_ptr<IFrameTransport> makeTransport(RpcChannel &rpc, FrameTransport kind, unsigned w, unsigned h,
    const std::string &adapter, const json::Array &codecs, uint32_t surfaceSeq, int targetFps) {
    std::unique_ptr<IFrameTransport> output;
    if (kind == FrameTransport::SharedMemory) output = std::make_unique<ShmTransport>(w, h);
    else if (kind == FrameTransport::WebSocket) {
        if (w % 2 == 0 && h % 2 == 0 && codecs.size() <= 2) {
            for (const auto &value : codecs) {
                const auto &codec = value.asString();
                if (codec != "avc1.640034" && codec != "hev1.1.6.L153.B0") continue;
                const unsigned fps = targetFps ? std::clamp(targetFps, 30, 120) : 120;
                output = video::makeStream(rpc, {w, h, fps, adapter, codec}, surfaceSeq);
                if (output) break;
            }
        }
        if (!output) output = std::make_unique<StreamTransport>(rpc, w, h);
    }
    else throw std::invalid_argument("Unsupported transport");
    return std::make_unique<ViewportTransport>(w, h, std::move(output));
}
std::unique_ptr<IFrameTransport> makeSensorTransport(std::shared_ptr<sm::CameraMapping> mapping, unsigned w, unsigned h) {
    return std::make_unique<CameraTransport>(std::move(mapping),w,h);
}

} // namespace render
