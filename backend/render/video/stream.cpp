#include "stream.hpp"
#include "logger.hpp"
#include <condition_variable>
#include <cstring>
#include <deque>
#include <mutex>
#include <thread>

namespace render::video {
namespace {
class VideoStream final : public IFrameTransport {
    RpcChannel &rpc;
    const Config config;
    const uint32_t surfaceSeq;
    std::string device, failure;
    std::mutex mutex;
    std::condition_variable ready;
    bool stopping = false;
    uint64_t queued = 0;
    std::vector<uint8_t> pixels;
    std::deque<AccessUnit> encoded;
    uint32_t sequence = 0;
    std::thread worker;

    void run() {
        try {
            auto encoder = open(config);
            std::vector<uint8_t> input;
            std::unique_lock lock(mutex);
            device = encoder->name();
            ready.notify_one();
            for (;;) {
                ready.wait(lock, [&] { return stopping || queued != 0; });
                if (stopping) return;
                AccessUnit unit;
                unit.stamp = queued;
                queued = 0;
                input.swap(pixels);
                lock.unlock();
                encoder->encode(input.data(), unit);
                if (unit.bytes.empty() || unit.bytes.size() > 32u * 1024u * 1024u)
                    throw std::runtime_error("Invalid compressed access unit");
                lock.lock();
                encoded.push_back(std::move(unit));
            }
        } catch (const std::exception &error) {
            std::lock_guard lock(mutex);
            failure = error.what();
            ready.notify_one();
        }
    }
    void close() {
        {
            std::lock_guard lock(mutex);
            stopping = true;
        }
        ready.notify_one();
        if (worker.joinable()) worker.join();
    }
public:
    VideoStream(RpcChannel &channel, const Config &cfg, uint32_t seq)
        : rpc(channel), config(cfg), surfaceSeq(seq), worker([this] { run(); }) {
        std::unique_lock lock(mutex);
        ready.wait(lock, [&] { return !device.empty() || !failure.empty(); });
        if (!failure.empty()) {
            lock.unlock();
            close();
            throw std::runtime_error(failure);
        }
    }
    ~VideoStream() override { close(); }
    json::Value descriptor() const override {
        return json::Object{{"kind", "ws"}, {"format", "annex-b"}, {"width", config.width},
            {"height", config.height}, {"codec", config.codec}, {"encoder", device}};
    }
    void publish(const uint8_t *source, unsigned stride, uint64_t stamp) override {
        // Only coalesce before encoding. A delta picture can refer to any previously sent access unit.
        const unsigned row = config.width * 4;
        std::lock_guard lock(mutex);
        if (stopping) return;
        pixels.resize(size_t(row) * config.height);
        if (stride == row) std::memcpy(pixels.data(), source, pixels.size());
        else for (unsigned y = 0; y < config.height; ++y)
            std::memcpy(pixels.data() + y * row, source + y * stride, row);
        queued = stamp;
        ready.notify_one();
    }
    void poll() override {
        std::unique_lock lock(mutex);
        if (stopping) return;
        if (!failure.empty()) {
            stopping = true;
            lock.unlock();
            logMsg(LogLevel::Warn, "Video encoder stopped: ", failure);
            if (!rpc.sendNotification("render.videoFallback", json::Object{{"surfaceSeq", surfaceSeq}}))
                throw RenderPeerClosed{};
            return;
        }
        while (!encoded.empty()) {
            auto unit = std::move(encoded.front());
            encoded.pop_front();
            lock.unlock();
            const uint32_t size = uint32_t(unit.bytes.size());
            const uint32_t header[] = {0x534d5643u, 2u, surfaceSeq, unit.key ? 1u : 0u,
                uint32_t(unit.stamp), uint32_t(unit.stamp >> 32), ++sequence, size};
            if (!rpc.sendBinary(header, sizeof(header), unit.bytes.data(), size)) throw RenderPeerClosed{};
            lock.lock();
        }
    }
};
} // namespace

std::unique_ptr<IFrameTransport> makeStream(RpcChannel &rpc, const Config &cfg, uint32_t surfaceSeq) {
    try {
        return std::make_unique<VideoStream>(rpc, cfg, surfaceSeq);
    } catch (const std::exception &error) {
        logMsg(LogLevel::Info, "Unavailable encoder ", cfg.codec, ": ", error.what());
        return {};
    }
}
} // namespace render::video
