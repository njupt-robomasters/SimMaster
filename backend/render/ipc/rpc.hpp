#pragma once
#include "json.hpp"
#include "platform/host.hpp"
#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

namespace render {

// A closed host is a normal shutdown signal even with GPU work in flight.
struct RenderPeerClosed {};

// Byte tunnel. Four-byte LE length, bit 31 denotes binary, otherwise JSON-RPC 2.0.
// All writes are serialized on a dedicated writer thread so slow viewers never stall
// the main render loop or the live USB sub-camera.
class RpcChannel {
  public:
    static constexpr uint32_t kMaxMessageBytes = 1u * 1024u * 1024u; // 1 MB hard guard

    RpcChannel() = default;
    ~RpcChannel();
    RpcChannel(const RpcChannel &) = delete;
    RpcChannel &operator=(const RpcChannel &) = delete;

    bool connect(uint16_t port, const std::string &token, int timeoutMs = 5000);
    void disconnect(bool flushControl = false);
    bool isConnected() const { return client_.isConnected() && !writeFailed_.load(std::memory_order_acquire); }

    // Non-blocking poll + receive. Returns:
    //   1 if a valid JSON message was received into `out`
    //   2 if a binary SRF2 frame was received
    //   0 if no data ready right now
    //  -1 on EOF, oversized frame, malformed JSON, or socket error (auto-disconnects & logs Error).
    int tryReceive(json::Value &out, std::string &payload, int timeoutMs = 0);

    // Queues an ordered binary payload (e.g. encoded video AU). Never blocks on socket I/O.
    bool sendBinary(const void *header, uint32_t headerBytes, const void *data, uint32_t dataBytes);
    // Overwrites the 1-slot latest-frame buffer (e.g. raw BGRA8 viewport). Never blocks on socket I/O.
    bool sendBinaryLatest(const void *header, uint32_t headerBytes, const void *data, uint32_t dataBytes);
    size_t pendingBinaryCount() const;
    void dropPendingFrames();

    bool sendMessage(const json::Value &msg);
    bool sendResult(const json::Value &id, json::Value result);
    bool sendError(const json::Value &id, int code, const std::string &message);
    bool sendNotification(const std::string &method, json::Value params);

  private:
    struct PendingBinary {
        std::vector<uint8_t> header;
        std::vector<uint8_t> data;
    };

    void writerLoop();

    platform::TcpClient client_;
    mutable std::mutex writeMu_;
    std::condition_variable writeCv_;
    std::deque<std::string> controlQueue_;
    std::deque<PendingBinary> queuedBinary_;
    std::optional<PendingBinary> latestBinary_;
    std::vector<uint8_t> recycledLatestBuf_;
    std::thread writerThread_;
    bool writerStop_ = false;
    std::atomic<bool> writeFailed_{false};
};

} // namespace render
