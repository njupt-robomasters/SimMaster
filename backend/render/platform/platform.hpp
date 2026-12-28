#pragma once
#include "Common/interface/RefCntAutoPtr.hpp"
#include "Graphics/GraphicsEngine/interface/DeviceContext.h"
#include "Graphics/GraphicsEngine/interface/Fence.h"
#include "Graphics/GraphicsEngine/interface/RenderDevice.h"
#include "Graphics/GraphicsEngine/interface/SwapChain.h"
#include "Platforms/interface/NativeWindow.h"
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

struct AdapterInfo {
    Diligent::Uint32 id = 0;
    Diligent::GraphicsAdapterInfo info{};
    uint64_t luid = 0;
    uint64_t dedicatedVramBytes = 0;
    const char *typeName() const {
        if (info.Type == Diligent::ADAPTER_TYPE_DISCRETE) return "discrete";
        if (info.Type == Diligent::ADAPTER_TYPE_INTEGRATED) return "integrated";
        return "software";
    }
};

enum class FenceWaitResult {
    Completed,
    Timeout,
    DeviceRemoved
};

struct GraphicsContext {
    Diligent::RefCntAutoPtr<Diligent::IRenderDevice> device;
    Diligent::RefCntAutoPtr<Diligent::IDeviceContext> context;
    Diligent::RefCntAutoPtr<Diligent::ISwapChain> chain;
    std::string backendName;

    bool supportsInlineRays() const {
        const auto &info = device->GetDeviceInfo();
        return (info.Type != Diligent::RENDER_DEVICE_TYPE_VULKAN || info.APIVersion >= Diligent::Version{1, 3}) &&
               info.Features.RayTracing == Diligent::DEVICE_FEATURE_STATE_ENABLED &&
               (device->GetAdapterInfo().RayTracing.CapFlags & Diligent::RAY_TRACING_CAP_FLAG_INLINE_RAY_TRACING);
    }
};

struct UiRect {
    int left = 0, top = 0, right = 0, bottom = 0;
};

// Standalone interactive OS window. NEVER instantiated in --headless or --host-port mode.
class NativeWindow {
  public:
    NativeWindow(unsigned width, unsigned height, bool noActivate, bool hidden, bool adaptiveDefault);
    ~NativeWindow();
    NativeWindow(const NativeWindow &) = delete;
    NativeWindow &operator=(const NativeWindow &) = delete;

    bool poll();
    void showAfterFirstFrame(bool noActivate);
    InputState consumeInput();
    std::pair<unsigned, unsigned> size() const;
    float dpiScale() const;
    double displayRefreshHz();
    void setTitle(const std::string &text);
    void setUiEnabled(bool enabled);
    void setUiScale(unsigned clientW, unsigned clientH, unsigned renderW, unsigned renderH);
    void setUiPanelRects(UiRect mainPanel, UiRect propsPanel);
    void cancelInput();
    const Diligent::NativeWindow &nativeHandle() const;

  private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

// Graphics backend factory (D3D12 on Windows, Vulkan on Linux, Metal placeholder on macOS).
std::vector<AdapterInfo> enumerateAdapters(bool enableDebugLayer, bool allowSoftware);
void createGraphicsDevice(const AdapterInfo &adapter, bool enableDebugLayer, GraphicsContext &out);
void createWindowSwapChain(GraphicsContext &g, const NativeWindow &window);
void presentWindowSwapChain(GraphicsContext &g, bool vsync);
const char *graphicsBackendLabel();
bool createExclusiveFile(const std::filesystem::path &path);
std::string driverVersion(Diligent::IRenderDevice *device);
FenceWaitResult waitForFence(Diligent::IFence *fence, uint64_t value, uint32_t timeoutMs = 2000);
std::string describeDeviceRemovedReason(Diligent::IRenderDevice *device);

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
    std::atomic<uint64_t> timestamp0; // Simulation nanoseconds for each image slot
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
    void swap(SharedFramebuffer &other) noexcept;
    bool isValid() const { return header_ != nullptr; }

    const std::string &name() const { return name_; }
    uint32_t width() const { return width_; }
    uint32_t height() const { return height_; }
    uint32_t stride() const { return stride_; }
    uint32_t slotBytes() const { return slotBytes_; }

    // Writes BGRA8 rows into the inactive slot, then atomically flips activeSlot and increments frameSeq.
    void publishFrame(const uint8_t *srcData, uint32_t srcRowStride, bool srcIsRgba = false, uint64_t timestampNs = 0);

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

// Loopback TCP client for Channel 1 (127.0.0.1:<port>, TCP_NODELAY).
class TcpClient {
  public:
    TcpClient() = default;
    ~TcpClient();
    TcpClient(const TcpClient &) = delete;
    TcpClient &operator=(const TcpClient &) = delete;

    bool connectLoopback(uint16_t port, int timeoutMs = 5000);
    void close();
    bool isConnected() const;

    // Non-blocking poll for incoming bytes (timeoutMs == 0 polls immediately).
    // Returns >0 if readable, 0 on timeout, -1 on error.
    int pollReadable(int timeoutMs);
    bool readExact(void *dst, size_t bytes, int timeoutMs = 5000);
    bool writeAll(const void *src, size_t bytes);

  private:
    intptr_t sock_ = -1;
};

// Background stdin EOF watcher for zombie-free child termination.
class StdinEofWatcher {
  public:
    StdinEofWatcher();
    ~StdinEofWatcher();
    StdinEofWatcher(const StdinEofWatcher &) = delete;
    StdinEofWatcher &operator=(const StdinEofWatcher &) = delete;

    void start();
    bool eofReached() const { return eof_->load(std::memory_order_acquire); }

  private:
    std::shared_ptr<std::atomic<bool>> eof_ = std::make_shared<std::atomic<bool>>(false);
    std::shared_ptr<std::atomic<bool>> alive_ = std::make_shared<std::atomic<bool>>(true);
    bool started_ = false;
    static void waitForEof();
};

// Background CPU/GPU monitor for standalone ImGui stats.
class SystemMonitor {
  public:
    explicit SystemMonitor(uint64_t adapterLuid, uint32_t intervalMs = 500);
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
