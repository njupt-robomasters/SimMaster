#include "rpc.hpp"
#include "logger.hpp"

namespace render {

bool RpcChannel::connect(uint16_t port, const std::string &token, int timeoutMs) {
    if (!client_.connectLoopback(port, timeoutMs)) {
        logMsg(LogLevel::Error, "Failed to connect JSON-RPC control channel on 127.0.0.1:", port);
        return false;
    }
    if (!token.empty() && !client_.writeAll(token.data(), token.size())) return false;
    logMsg(LogLevel::Info, "Connected JSON-RPC control channel on 127.0.0.1:", port);
    return true;
}

void RpcChannel::disconnect() { client_.close(); }

int RpcChannel::tryReceive(json::Value &out, std::string &payload, int timeoutMs) {
    if (!client_.isConnected()) return -1;
    const int ready = client_.pollReadable(timeoutMs);
    if (ready == 0) return 0;
    if (ready < 0) {
        logMsg(LogLevel::Error, "JSON-RPC socket poll error; disconnecting");
        disconnect();
        return -1;
    }

    uint8_t lenBuf[4]{};
    if (!client_.readExact(lenBuf, 4, 3000)) {
        logMsg(LogLevel::Info, "JSON-RPC control channel closed by host");
        disconnect();
        return -1;
    }
    const uint32_t tag = static_cast<uint32_t>(lenBuf[0]) |
                         (static_cast<uint32_t>(lenBuf[1]) << 8) |
                         (static_cast<uint32_t>(lenBuf[2]) << 16) |
                         (static_cast<uint32_t>(lenBuf[3]) << 24);
    const uint32_t len = tag & 0x7fffffffu;
    if (len == 0 || len > kMaxMessageBytes) {
        logMsg(LogLevel::Error, "JSON-RPC invalid frame length ", len, " bytes (limit ", kMaxMessageBytes, "); disconnecting");
        disconnect();
        return -1;
    }

    payload.resize(len);
    if (!client_.readExact(payload.data(), len, 5000)) {
        logMsg(LogLevel::Error, "JSON-RPC truncated payload (", len, " bytes); disconnecting");
        disconnect();
        return -1;
    }

    if (tag >> 31) return 2;
    try {
        out = json::parse(payload);
        if (!out.isObject() || !out.find("jsonrpc") || out.find("jsonrpc")->asString() != "2.0") {
            logMsg(LogLevel::Error, "JSON-RPC protocol violation: missing jsonrpc=2.0; disconnecting");
            disconnect();
            return -1;
        }
        return 1;
    } catch (const std::exception &ex) {
        logMsg(LogLevel::Error, "JSON-RPC malformed JSON: ", ex.what(), "; disconnecting");
        disconnect();
        return -1;
    }
}

bool RpcChannel::sendBinary(const void *header, uint32_t headerBytes, const void *data, uint32_t dataBytes) {
    const auto tag = 0x80000000u | (headerBytes + dataBytes);
    return client_.isConnected() && client_.writeAll(&tag, 4) &&
           client_.writeAll(header, headerBytes) && client_.writeAll(data, dataBytes);
}

bool RpcChannel::sendMessage(const json::Value &msg) {
    if (!client_.isConnected()) return false;
    const std::string payload = json::stringify(msg);
    if (payload.size() > kMaxMessageBytes) {
        logMsg(LogLevel::Error, "JSON-RPC outgoing message exceeds limit: ", payload.size());
        disconnect();
        return false;
    }
    const uint32_t len = static_cast<uint32_t>(payload.size());
    uint8_t header[4] = {
        static_cast<uint8_t>(len & 0xFFu),
        static_cast<uint8_t>((len >> 8) & 0xFFu),
        static_cast<uint8_t>((len >> 16) & 0xFFu),
        static_cast<uint8_t>((len >> 24) & 0xFFu)
    };
    if (!client_.writeAll(header, 4) || !client_.writeAll(payload.data(), payload.size())) {
        logMsg(LogLevel::Error, "JSON-RPC write failed; disconnecting");
        disconnect();
        return false;
    }
    return true;
}

bool RpcChannel::sendResult(const json::Value &id, json::Value result) {
    json::Object msg;
    msg["jsonrpc"] = "2.0";
    msg["id"] = id;
    msg["result"] = std::move(result);
    return sendMessage(json::Value(std::move(msg)));
}

bool RpcChannel::sendError(const json::Value &id, int code, const std::string &message) {
    json::Object err;
    err["code"] = code;
    err["message"] = message;
    json::Object msg;
    msg["jsonrpc"] = "2.0";
    msg["id"] = id;
    msg["error"] = json::Value(std::move(err));
    return sendMessage(json::Value(std::move(msg)));
}

bool RpcChannel::sendNotification(const std::string &method, json::Value params) {
    json::Object msg;
    msg["jsonrpc"] = "2.0";
    msg["method"] = method;
    msg["params"] = std::move(params);
    return sendMessage(json::Value(std::move(msg)));
}

} // namespace render
