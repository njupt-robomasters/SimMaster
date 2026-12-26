#pragma once
#include "file_io.hpp"
#include "frame_delay.hpp"
#include "logger.hpp"
#include "options.hpp"
#include "platform/platform.hpp"
#include "scene.hpp"

#include <array>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <filesystem>
#include <string>
#include <utility>
#include <vector>

namespace simrender {

using Clock = std::chrono::steady_clock;

inline constexpr auto kSessionTransition = Diligent::RESOURCE_STATE_TRANSITION_MODE_TRANSITION;
inline constexpr Diligent::TEXTURE_FORMAT kSessionColorFormat = Diligent::TEX_FORMAT_BGRA8_UNORM;

// Match RenderSettings.ComputeRenderSize: SHM/present output stays at exact window physical pixels.
inline std::pair<unsigned, unsigned> renderSize(unsigned width, unsigned height) {
    width = std::clamp(width, 64u, 7680u);
    height = std::clamp(height, 64u, 4320u);
    return {width, height};
}

// Match RenderSettings.ComputeInternalRenderSize: fixed 1920x1080 internal 3D rendering budget.
inline std::pair<unsigned, unsigned> internalRenderSize(unsigned outWidth, unsigned outHeight) {
    constexpr uint64_t budget = 1920ull * 1080ull;
    const unsigned width = std::clamp(outWidth, 64u, 7680u);
    const unsigned height = std::clamp(outHeight, 64u, 4320u);
    const uint64_t pixels = static_cast<uint64_t>(width) * height;
    if (pixels <= budget) return {width, height};
    const double scale = std::sqrt(static_cast<double>(budget) / static_cast<double>(pixels));
    const unsigned rw = std::clamp(static_cast<unsigned>(std::lround(width * scale)) & ~1u, 64u, width);
    const unsigned rh = std::clamp(static_cast<unsigned>(std::lround(height * scale)) & ~1u, 64u, height);
    return {rw, rh};
}

struct CliArgs {
    bool listAdapters = false;
    bool headless = false;
    bool showUi = false;
    bool noUi = false;
    bool noActivate = false;
    bool dx12Debug = false;
    bool allowSoftwareAdapter = false;
    bool rtFullRes = false;
    uint16_t hostPort = 0;
    std::string sessionToken;
    std::string adapter = "auto";
    std::filesystem::path configDir;
    std::filesystem::path logDir;
    std::filesystem::path cacheDir;
    std::filesystem::path assetsDir;
    bool hasLogLevel = false;
    LogLevel logLevel = LogLevel::Info;
    int logMaxMb = -1;
    int logRetentionDays = -1;
    std::filesystem::path assetPath;
    std::string arenaId = "rmuc2027_7v7";
    std::filesystem::path capturePath;
    unsigned width = 1280, height = 720;
    bool sizeSpecified = false;
    bool tierSpecified = false;
    int tier = 2;
    int rt = -1; // -1 = auto
    int camera = 1;
    int view = 1;
    int venue = 0;
    int preset = 0;
    int detailPanel = 0; // 1=quality, 2=ray, 3=imaging
    int hintPreview = 0;
    int propsPanel = -1; // 0..4 opens props panel on that tab
    int rtAoSamples = -1;
    std::string msaaOverride;
    float advanceSec = 0.f;
    std::string propEvents;
};

struct OffscreenTargets {
    FrameDelay video;
    Diligent::RefCntAutoPtr<Diligent::ITexture> color;
    Diligent::RefCntAutoPtr<Diligent::ITexture> depth;
    std::array<Diligent::RefCntAutoPtr<Diligent::ITexture>, 2> staging;
    std::array<Diligent::RefCntAutoPtr<Diligent::IFence>, 2> fence;
    std::array<Diligent::Uint64, 2> fenceValue{0, 0};
    std::array<bool, 2> slotPending{false, false};
    int writeSlot = 0;
    unsigned width = 0, height = 0;

    struct ReadbackStatus {
        platform::FenceWaitResult result = platform::FenceWaitResult::Completed;
        double readbackMs = 0.0;
    };

    void releaseAll(platform::GraphicsContext &g);
    void ensure(platform::GraphicsContext &g, unsigned w, unsigned h, bool needStaging);
    platform::FenceWaitResult copyToSharedMemorySync(platform::GraphicsContext &g, platform::SharedFramebuffer &shm);
    ReadbackStatus submitAndReadbackAsync(platform::GraphicsContext &g, platform::SharedFramebuffer &shm, int delayMs);
};

platform::AdapterInfo selectAdapter(const std::vector<platform::AdapterInfo> &adapters, const std::string &choice);
void captureTextureToFile(platform::GraphicsContext &g, Diligent::ITexture *source, const std::filesystem::path &path);
std::filesystem::path resolveArenaAssetPath(const std::filesystem::path &assetsRoot, const std::string &arenaId,
                                            const std::filesystem::path &overridePath);
std::filesystem::path resolveRobotRoot(const std::filesystem::path &assetsRoot);
uint64_t adapterVramBytes(const platform::AdapterInfo &a);
std::vector<std::filesystem::path> lightweightArenaPaths(const std::filesystem::path &assetsRoot);
void applyArenaOverviewCamera(Camera &camera, const std::string &arenaId, float fovDeg);

int runHosted(const CliArgs &cli, const std::filesystem::path &assetsRoot, const RenderOptionsSchema &schema);

} // namespace simrender
