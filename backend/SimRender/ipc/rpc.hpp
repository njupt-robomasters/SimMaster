#pragma once
#include "json.hpp"
#include "platform/platform.hpp"
#include <cstdint>
#include <string>

namespace simrender {

// Channel 1: 4-byte little-endian length prefix + UTF-8 JSON-RPC 2.0.
class RpcChannel {
  public:
    static constexpr uint32_t kMaxMessageBytes = 1u * 1024u * 1024u; // 1 MB hard guard

    bool connect(uint16_t port, int timeoutMs = 5000);
    void disconnect();
    bool isConnected() const { return client_.isConnected(); }

    // Non-blocking poll + receive. Returns:
    //   1 if a valid JSON message was received into `out`
    //   0 if no data ready right now
    //  -1 on EOF, oversized frame, malformed JSON, or socket error (auto-disconnects & logs Error).
    int tryReceive(json::Value &out, int timeoutMs = 0);

    bool sendMessage(const json::Value &msg);
    bool sendResult(const json::Value &id, json::Value result);
    bool sendError(const json::Value &id, int code, const std::string &message);
    bool sendNotification(const std::string &method, json::Value params);

  private:
    platform::TcpClient client_;
};

} // namespace simrender
