#include "stream.hpp"
#include "logger.hpp"
#include <condition_variable>
#include <cstring>
#include <deque>
#include <mutex>
#include <thread>

namespace render::video {
namespace {
constexpr size_t kMaxEncodedUnits = 4;

class VideoStream final : public IFrameTransport {
    RpcChannel &rpc;
    const Config config;
    const uint32_t surfaceSeq;
    EncoderFactory factory;
    std::string device, failure;
    std::mutex mutex;
    std::condition_variable ready;
    bool stopping = false;
    bool forceNextKey = true;
    uint64_t streamGen = 1;
    uint64_t queued = 0;
    uint64_t queuedGen = 0;
    std::vector<uint8_t> pixels;
    std::vector<uint8_t> publishScratch;
    std::deque<AccessUnit> encoded;
    uint32_t sequence = 0;
    std::thread worker;

    void run() {
        try {
            auto encoder = factory(config);
            if (!encoder) throw std::runtime_error("Encoder factory returned null");
            std::vector<uint8_t> input;
            std::unique_lock lock(mutex);
            device = encoder->name();
            ready.notify_one();
            for (;;) {
                ready.wait(lock, [&] { return stopping || queued != 0; });
                if (stopping) return;
                AccessUnit unit;
                unit.stamp = queued;
                const uint64_t gen = queuedGen;
                const bool requestKey = forceNextKey;
                queued = 0;
                forceNextKey = false;
                input.swap(pixels);
                lock.unlock();
                encoder->encode(input.data(), unit, requestKey);
                if (unit.bytes.size() > 32u * 1024u * 1024u)
                    throw std::runtime_error("Invalid compressed access unit");
                lock.lock();
                if (stopping) return;
                if (gen != streamGen) continue;
                if (unit.bytes.empty()) {
                    // Non-fatal single-frame drop (e.g. hardware encoder skipped a frame): recover on next IDR.
                    forceNextKey = true;
                    continue;
                }
                if (encoded.size() >= kMaxEncodedUnits) {
                    // Drop the entire backlog to keep GOP integrity and recover cleanly with an IDR.
                    encoded.clear();
                    if (!unit.key) {
                        forceNextKey = true;
                        continue;
                    }
                }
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
    VideoStream(RpcChannel &channel, const Config &cfg, uint32_t seq, EncoderFactory create)
        : rpc(channel), config(cfg), surfaceSeq(seq), factory(std::move(create)), worker([this] { run(); }) {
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
    void invalidate() override {
        IFrameTransport::invalidate();
        {
            std::lock_guard lock(mutex);
            ++streamGen;
            queued = 0;
            queuedGen = 0;
            encoded.clear();
            forceNextKey = true;
        }
        rpc.dropPendingFrames();
    }
    void publish(const uint8_t *source, unsigned stride, uint64_t stamp) override {
        // Pack pixels outside the lock so the worker never contends with the main loop.
        const unsigned row = config.width * 4;
        const size_t total = size_t(row) * config.height;
        publishScratch.resize(total);
        if (stride == row) {
            std::memcpy(publishScratch.data(), source, total);
        } else {
            for (unsigned y = 0; y < config.height; ++y)
                std::memcpy(publishScratch.data() + y * row, source + y * stride, row);
        }
        {
            std::lock_guard lock(mutex);
            if (stopping) return;
            pixels.swap(publishScratch);
            queued = stamp;
            queuedGen = streamGen;
        }
        ready.notify_one();
    }
    void poll() override {
        std::unique_lock lock(mutex);
        if (stopping) return;
        if (!failure.empty()) {
            stopping = true;
            const std::string err = failure;
            lock.unlock();
            logMsg(LogLevel::Warn, "Video encoder stopped: ", err);
            if (!rpc.sendNotification("render.videoFallback", json::Object{{"surfaceSeq", surfaceSeq}}))
                throw RenderPeerClosed{};
            return;
        }
        while (!encoded.empty() && rpc.pendingBinaryCount() < kMaxEncodedUnits) {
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

std::unique_ptr<IFrameTransport> makeStream(RpcChannel &rpc, const Config &cfg, uint32_t surfaceSeq,
                                            EncoderFactory factory) {
    try {
        return std::make_unique<VideoStream>(rpc, cfg, surfaceSeq, std::move(factory));
    } catch (const std::exception &error) {
        logMsg(LogLevel::Info, "Unavailable encoder ", cfg.codec, ": ", error.what());
        return {};
    }
}

std::unique_ptr<IFrameTransport> makeStream(RpcChannel &rpc, const Config &cfg, uint32_t surfaceSeq) {
    return makeStream(rpc, cfg, surfaceSeq, [](const Config &c) { return open(c); });
}
} // namespace render::video
