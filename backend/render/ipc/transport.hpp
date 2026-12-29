#pragma once
#include "rpc.hpp"
#include "frame_delay.hpp"
#include <memory>

namespace render {

// Readback bytes are borrowed synchronously. Stamp is epoch:cameraSeq for the
// viewport, simulation ns for sensor SMIC. No simulation or HUD objects cross here.
class IFrameTransport {
  public:
    virtual ~IFrameTransport() = default;
    virtual void publish(const uint8_t *bgra, unsigned stride, uint64_t stamp) = 0;
    virtual json::Value descriptor() const = 0;
    virtual void setDelay(int) {}
    virtual void poll() {}
};

enum class FrameTransport { SharedMemory, WebSocket, WebRtc };
std::unique_ptr<IFrameTransport> makeTransport(RpcChannel &rpc, FrameTransport kind, unsigned width, unsigned height);
std::unique_ptr<IFrameTransport> makeSensorTransport(RpcChannel &rpc, unsigned width, unsigned height);

} // namespace render
