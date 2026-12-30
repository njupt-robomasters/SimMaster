#pragma once
#include "rpc.hpp"
#include "frame_delay.hpp"
#include <memory>

namespace sm { struct CameraMapping; }

namespace render {

// Readback bytes are borrowed synchronously. Stamp is epoch:cameraSeq for the
// viewport, host monotonic sample ns for the camera mapping.
class IFrameTransport {
    uint64_t generation_ = 1;
  public:
    virtual ~IFrameTransport() = default;
    virtual void publish(const uint8_t *bgra, unsigned stride, uint64_t stamp) = 0;
    virtual json::Value descriptor() const = 0;
    virtual void setDelay(int) {}
    virtual void poll() {}
    uint64_t generation() const { return generation_; }
    virtual void invalidate() { ++generation_; }
};

// GPU completion can race an arena or surface change. Bind ownership and
// generation at submit time, not when the asynchronous readback completes.
struct PendingFrame {
    std::shared_ptr<IFrameTransport> sink;
    uint64_t generation = 0, stamp = 0;

    PendingFrame() = default;
    PendingFrame(std::shared_ptr<IFrameTransport> owner, uint64_t tag)
        : sink(std::move(owner)), generation(sink->generation()), stamp(tag) {}
    void complete(const uint8_t *pixels, unsigned stride) {
        auto owner = std::move(sink);
        if (owner && generation == owner->generation()) owner->publish(pixels, stride, stamp);
    }
};

enum class FrameTransport { SharedMemory, WebSocket, WebRtc };
std::unique_ptr<IFrameTransport> makeTransport(RpcChannel &rpc, FrameTransport kind, unsigned width, unsigned height,
    const std::string &adapter, const json::Array &codecs, uint32_t surfaceSeq, int targetFps);
std::unique_ptr<IFrameTransport> makeSensorTransport(std::shared_ptr<sm::CameraMapping>, unsigned width, unsigned height);

} // namespace render
