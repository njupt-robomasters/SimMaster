#pragma once
#include "json.hpp"
#include "platform/host.hpp"
#include <cstdint>
#include <string>

namespace render {

// A closed host is a normal shutdown signal even with GPU work in flight.
struct RenderPeerClosed {};

// Byte tunnel. Four-byte LE length, bit 31 denotes binary, otherwise JSON-RPC 2.0.
// The Engine never decodes viewport, camera or sensor payloads.
class RpcChannel {
  public:
    static constexpr uint32_t kMaxMessageBytes = 1u * 1024u * 1024u; // 1 MB hard guard

    bool connect(uint16_t port, const std::string &token, int timeoutMs = 5000);
    void disconnect();
    bool isConnected() const { return client_.isConnected(); }

    // Non-blocking poll + receive. Returns:
    //   1 if a valid JSON message was received into `out`
    //   2 if a binary SRF2 frame was received
    //   0 if no data ready right now
    //  -1 on EOF, oversized frame, malformed JSON, or socket error (auto-disconnects & logs Error).
    int tryReceive(json::Value &out, std::string &payload, int timeoutMs = 0);
    bool sendBinary(const void *header, uint32_t headerBytes, const void *data, uint32_t dataBytes);

    bool sendMessage(const json::Value &msg);
    bool sendResult(const json::Value &id, json::Value result);
    bool sendError(const json::Value &id, int code, const std::string &message);
    bool sendNotification(const std::string &method, json::Value params);

  private:
    platform::TcpClient client_;
};

} // namespace render
