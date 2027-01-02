#include "rpc.hpp"
#include "logger.hpp"
#include <chrono>
#include <cstring>
#include <stdexcept>

namespace render {

RpcChannel::~RpcChannel() {
    disconnect(false);
}

bool RpcChannel::connect(uint16_t port, const std::string &token, int timeoutMs) {
    disconnect(false);
    if (!client_.connectLoopback(port, timeoutMs)) {
        logMsg(LogLevel::Error, "Failed to connect JSON-RPC control channel on 127.0.0.1:", port);
        return false;
    }
    if (!client_.writeAll(token.data(), token.size())) {
        client_.close();
        return false;
    }
    {
        std::lock_guard<std::mutex> lock(writeMu_);
        writerStop_ = false;
        writeFailed_.store(false, std::memory_order_release);
        controlQueue_.clear();
        queuedBinary_.clear();
        latestBinary_.reset();
    }
    writerThread_ = std::thread(&RpcChannel::writerLoop, this);
    logMsg(LogLevel::Info, "Connected JSON-RPC control channel on 127.0.0.1:", port);
    return true;
}

void RpcChannel::disconnect(bool flushControl) {
    if (writerThread_.joinable()) {
        if (flushControl && !writeFailed_.load(std::memory_order_acquire)) {
            std::unique_lock<std::mutex> lock(writeMu_);
            queuedBinary_.clear();
            latestBinary_.reset();
            writeCv_.wait_for(lock, std::chrono::milliseconds(250), [&] {
                return controlQueue_.empty() || writeFailed_.load(std::memory_order_acquire);
            });
        }
        {
            std::lock_guard<std::mutex> lock(writeMu_);
            writerStop_ = true;
            controlQueue_.clear();
            queuedBinary_.clear();
            latestBinary_.reset();
        }
        writeCv_.notify_all();
        client_.shutdown();
        writerThread_.join();
    }
    client_.close();
}

void RpcChannel::writerLoop() {
    for (;;) {
        std::string control;
        std::optional<PendingBinary> binary;
        bool fromLatest = false;
        {
            std::unique_lock<std::mutex> lock(writeMu_);
            writeCv_.wait(lock, [&] {
                return writerStop_ || !controlQueue_.empty() || !queuedBinary_.empty() || latestBinary_.has_value();
            });
            if (!controlQueue_.empty()) {
                control = std::move(controlQueue_.front());
                controlQueue_.pop_front();
            } else if (!queuedBinary_.empty()) {
                binary = std::move(queuedBinary_.front());
                queuedBinary_.pop_front();
            } else if (latestBinary_.has_value()) {
                binary = std::move(latestBinary_);
                latestBinary_.reset();
                fromLatest = true;
            } else if (writerStop_) {
                break;
            }
        }

        bool ok = true;
        if (!control.empty()) {
            const uint32_t len = static_cast<uint32_t>(control.size());
            const uint8_t lenBytes[4] = {
                static_cast<uint8_t>(len & 0xFFu),
                static_cast<uint8_t>((len >> 8) & 0xFFu),
                static_cast<uint8_t>((len >> 16) & 0xFFu),
                static_cast<uint8_t>((len >> 24) & 0xFFu)
            };
            const platform::IoSlice slices[2] = {
                {lenBytes, sizeof(lenBytes)},
                {control.data(), control.size()}
            };
            ok = client_.writeAllV(slices, 2);
            if (ok) {
                std::lock_guard<std::mutex> lock(writeMu_);
                if (controlQueue_.empty()) writeCv_.notify_all();
            }
        } else if (binary.has_value()) {
            const uint32_t total = static_cast<uint32_t>(binary->header.size() + binary->data.size());
            const uint32_t tag = 0x80000000u | total;
            const uint8_t tagBytes[4] = {
                static_cast<uint8_t>(tag & 0xFFu),
                static_cast<uint8_t>((tag >> 8) & 0xFFu),
                static_cast<uint8_t>((tag >> 16) & 0xFFu),
                static_cast<uint8_t>((tag >> 24) & 0xFFu)
            };
            platform::IoSlice slices[3];
            size_t count = 0;
            slices[count++] = {tagBytes, sizeof(tagBytes)};
            if (!binary->header.empty()) slices[count++] = {binary->header.data(), binary->header.size()};
            if (!binary->data.empty()) slices[count++] = {binary->data.data(), binary->data.size()};
            ok = client_.writeAllV(slices, count);
            if (fromLatest) {
                std::lock_guard<std::mutex> lock(writeMu_);
                recycledLatestBuf_ = std::move(binary->data);
            }
        }

        if (!ok) {
            writeFailed_.store(true, std::memory_order_release);
            writeCv_.notify_all();
            break;
        }
    }
}

int RpcChannel::tryReceive(json::Value &out, std::string &payload, int timeoutMs) {
    if (!isConnected()) {
        disconnect(false);
        return -1;
    }
    const int ready = client_.pollReadable(timeoutMs);
    if (ready == 0) {
        if (writeFailed_.load(std::memory_order_acquire)) {
            disconnect(false);
            return -1;
        }
        return 0;
    }
    if (ready < 0) {
        logMsg(LogLevel::Error, "JSON-RPC socket poll error; disconnecting");
        disconnect(false);
        return -1;
    }

    uint8_t lenBuf[4]{};
    if (!client_.readExact(lenBuf, 4, 3000)) {
        logMsg(LogLevel::Info, "JSON-RPC control channel closed by host");
        disconnect(false);
        return -1;
    }
    const uint32_t tag = static_cast<uint32_t>(lenBuf[0]) |
                         (static_cast<uint32_t>(lenBuf[1]) << 8) |
                         (static_cast<uint32_t>(lenBuf[2]) << 16) |
                         (static_cast<uint32_t>(lenBuf[3]) << 24);
    const uint32_t len = tag & 0x7fffffffu;
    if (len == 0 || len > kMaxMessageBytes) {
        logMsg(LogLevel::Error, "JSON-RPC invalid frame length ", len, " bytes (limit ", kMaxMessageBytes, "); disconnecting");
        disconnect(false);
        return -1;
    }

    payload.resize(len);
    if (!client_.readExact(payload.data(), len, 5000)) {
        logMsg(LogLevel::Error, "JSON-RPC truncated payload (", len, " bytes); disconnecting");
        disconnect(false);
        return -1;
    }

    if (tag >> 31) return 2;
    try {
        out = json::parse(payload);
        if (!out.isObject() || !out.find("jsonrpc") || out.find("jsonrpc")->asString() != "2.0") {
            logMsg(LogLevel::Error, "JSON-RPC protocol violation: missing jsonrpc=2.0; disconnecting");
            disconnect(false);
            return -1;
        }
        return 1;
    } catch (const std::exception &ex) {
        logMsg(LogLevel::Error, "JSON-RPC malformed JSON: ", ex.what(), "; disconnecting");
        disconnect(false);
        return -1;
    }
}

bool RpcChannel::sendBinary(const void *header, uint32_t headerBytes, const void *data, uint32_t dataBytes) {
    if (!isConnected()) return false;
    PendingBinary frame;
    if (header && headerBytes) {
        const auto *h = static_cast<const uint8_t *>(header);
        frame.header.assign(h, h + headerBytes);
    }
    if (data && dataBytes) {
        const auto *d = static_cast<const uint8_t *>(data);
        frame.data.assign(d, d + dataBytes);
    }
    {
        std::lock_guard<std::mutex> lock(writeMu_);
        if (writerStop_ || writeFailed_.load(std::memory_order_acquire)) return false;
        queuedBinary_.push_back(std::move(frame));
    }
    writeCv_.notify_one();
    return true;
}

bool RpcChannel::sendBinaryLatest(const void *header, uint32_t headerBytes, const void *data, uint32_t dataBytes) {
    if (!isConnected()) return false;
    std::lock_guard<std::mutex> lock(writeMu_);
    if (writerStop_ || writeFailed_.load(std::memory_order_acquire)) return false;
    if (!latestBinary_.has_value()) {
        latestBinary_.emplace();
        if (!recycledLatestBuf_.empty()) latestBinary_->data = std::move(recycledLatestBuf_);
    }
    if (header && headerBytes) {
        const auto *h = static_cast<const uint8_t *>(header);
        latestBinary_->header.assign(h, h + headerBytes);
    } else {
        latestBinary_->header.clear();
    }
    if (data && dataBytes) {
        const auto *d = static_cast<const uint8_t *>(data);
        latestBinary_->data.resize(dataBytes);
        std::memcpy(latestBinary_->data.data(), d, dataBytes);
    } else {
        latestBinary_->data.clear();
    }
    writeCv_.notify_one();
    return true;
}

size_t RpcChannel::pendingBinaryCount() const {
    std::lock_guard<std::mutex> lock(writeMu_);
    return queuedBinary_.size() + (latestBinary_.has_value() ? 1u : 0u);
}

void RpcChannel::dropPendingFrames() {
    std::lock_guard<std::mutex> lock(writeMu_);
    queuedBinary_.clear();
    if (latestBinary_.has_value()) {
        recycledLatestBuf_ = std::move(latestBinary_->data);
        latestBinary_.reset();
    }
}

bool RpcChannel::sendMessage(const json::Value &msg) {
    if (!isConnected()) return false;
    std::string payload = json::stringify(msg);
    if (payload.size() > kMaxMessageBytes) {
        throw std::runtime_error("Render control message exceeds 1 MiB");
    }
    {
        std::lock_guard<std::mutex> lock(writeMu_);
        if (writerStop_ || writeFailed_.load(std::memory_order_acquire)) return false;
        controlQueue_.push_back(std::move(payload));
    }
    writeCv_.notify_one();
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
