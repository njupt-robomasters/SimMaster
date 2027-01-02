#pragma once
#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <ctime>
#include <filesystem>
#include <functional>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace render::platform {

std::vector<std::string> commandLine(int argc, char **argv);

struct InputState {
    bool w = false, a = false, s = false, d = false, rise = false, descend = false;
    bool toggleHud = false;
    float wheel = 0;
    int dx = 0, dy = 0;
};

struct SystemLoad {
    double processCpu = -1, totalCpu = -1, processGpu = -1, totalGpu = -1, vramUsedMb = -1;
    bool stale = false, cpuBelowResolution = false;
};

bool createExclusiveFile(const std::filesystem::path &path);

// Double-buffered zero-tear shared memory framebuffer (64-byte header + 2 x slotBytes BGRA8).
struct SharedFrameHeader {
    uint32_t magic;       // 0x534D4642 ('SMFB')
    uint32_t version;     // 2
    uint32_t width;
    uint32_t height;
    uint32_t stride;      // width * 4 (BGRA8)
    uint32_t format;      // 1 = BGRA8_UNORM
    uint32_t slotBytes;   // stride * height aligned to 64 bytes
    std::atomic<uint32_t> writeBeginSeq; // Low 32 bits of the last frame whose slot write began.
    std::atomic<uint64_t> frameSeq;
    std::atomic<uint32_t> activeSlot;
    std::atomic<uint32_t> flags;
    std::atomic<uint64_t> timestamp0; // Viewport stamp per slot when flags & 2: switchEpoch (hi), cameraSeq (lo)
    std::atomic<uint64_t> timestamp1;
};
static_assert(sizeof(SharedFrameHeader) == 64, "SharedFrameHeader must be 64 bytes");
static_assert(offsetof(SharedFrameHeader, writeBeginSeq) == 28 && offsetof(SharedFrameHeader, frameSeq) == 32);

class SharedFramebuffer {
  public:
    SharedFramebuffer() = default;
    ~SharedFramebuffer();
    SharedFramebuffer(const SharedFramebuffer &) = delete;
    SharedFramebuffer &operator=(const SharedFramebuffer &) = delete;

    bool create(const std::string &name, uint32_t width, uint32_t height);
    void destroy();
    bool isValid() const { return header_ != nullptr; }

    const std::string &name() const { return name_; }
    uint32_t width() const { return width_; }
    uint32_t height() const { return height_; }
    uint32_t stride() const { return stride_; }
    uint32_t slotBytes() const { return slotBytes_; }

    // Writes BGRA8 rows into the inactive slot, then atomically flips activeSlot and increments frameSeq.
    void publishFrame(const uint8_t *srcData, uint32_t srcRowStride, uint64_t timestampNs = 0);

  private:
    std::string name_;
    uint32_t width_ = 0, height_ = 0, stride_ = 0, slotBytes_ = 0;
    size_t totalBytes_ = 0;
    SharedFrameHeader *header_ = nullptr;
    uint8_t *slotsBase_ = nullptr;
    void *osHandle_ = nullptr;
    void *map(const std::string &name, size_t totalBytes);
    void unmap();
};

struct IoSlice {
    const void *data = nullptr;
    size_t size = 0;
};

// Loopback TCP client for Channel 1 (127.0.0.1:<port>, TCP_NODELAY).
class TcpClient {
  public:
    TcpClient() = default;
    ~TcpClient();
    TcpClient(const TcpClient &) = delete;
    TcpClient &operator=(const TcpClient &) = delete;

    bool connectLoopback(uint16_t port, int timeoutMs = 5000);
    void shutdown();
    void close();
    bool isConnected() const;

    // Non-blocking poll for incoming bytes (timeoutMs == 0 polls immediately).
    // Returns >0 if readable, 0 on timeout, -1 on error.
    int pollReadable(int timeoutMs);
    bool readExact(void *dst, size_t bytes, int timeoutMs = 5000);
    bool writeAll(const void *src, size_t bytes);
    bool writeAllV(const IoSlice *slices, size_t count);

  private:
    std::atomic<intptr_t> sock_{-1};
};

// Background stdin EOF watcher for zombie-free child termination.
class StdinEofWatcher {
  public:
    StdinEofWatcher();
    ~StdinEofWatcher();
    StdinEofWatcher(const StdinEofWatcher &) = delete;
    StdinEofWatcher &operator=(const StdinEofWatcher &) = delete;

    void start();
    void beginShutdown();
    bool eofReached() const { return eof_->load(std::memory_order_acquire); }

  private:
    std::shared_ptr<std::atomic<bool>> eof_ = std::make_shared<std::atomic<bool>>(false);
    std::shared_ptr<std::atomic<bool>> alive_ = std::make_shared<std::atomic<bool>>(true);
    std::shared_ptr<std::atomic<bool>> shuttingDown_ = std::make_shared<std::atomic<bool>>(false);
    bool started_ = false;
    static void waitForEof();
};

// Background CPU/GPU monitor. Pass processOnly=true in hosted mode to avoid global CPU/GPU polling.
class SystemMonitor {
  public:
    explicit SystemMonitor(uint64_t adapterLuid, uint32_t intervalMs = 500, bool processOnly = false);
    ~SystemMonitor();
    SystemMonitor(const SystemMonitor &) = delete;
    SystemMonitor &operator=(const SystemMonitor &) = delete;

    SystemLoad read();

  private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

// High-resolution frame pacer.
class FramePacer {
  public:
    using Clock = std::chrono::steady_clock;
    FramePacer();
    ~FramePacer();
    FramePacer(const FramePacer &) = delete;
    FramePacer &operator=(const FramePacer &) = delete;

    void reset();
    void wait(Clock::time_point frameStart, int targetFps);

  private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

// OS utility helpers.
void cleanupSharedFramebuffersOnExit() noexcept;
void installCrashHandler();
std::filesystem::path executablePath();
uint32_t processId();
void localTime(std::time_t tt, std::tm &out);
std::vector<std::filesystem::path> candidateCjkFonts();

} // namespace render::platform
