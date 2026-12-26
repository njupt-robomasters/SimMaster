#pragma once
#include "Common/interface/RefCntAutoPtr.hpp"
#include "Graphics/GraphicsEngine/interface/DeviceContext.h"
#include "Graphics/GraphicsEngine/interface/Query.h"
#include "Graphics/GraphicsEngine/interface/RenderDevice.h"
#include "platform/platform.hpp"
#include "props.hpp"
#include "quality.hpp"
#include <array>
#include <filesystem>
#include <functional>
#include <map>
#include <memory>
#include <string>
#include <vector>

struct Camera {
    std::array<float, 3> pos{};
    float yaw = 0, pitch = 0, speed = 5, focal = 1.75f;
    void preset(int);
    void presetWithFov(int, float fovDeg);
    void setFovDeg(float fovDeg);
    void update(const render::platform::InputState &, float);
};

struct IndustrialView {
    std::array<float, 3> eye{}, right{}, up{}, forward{};
    std::string owner;
};

struct CameraProfile {
    int preset = 0;
    float exposureMs = 2.f;
    bool stadium = true;
    int inspection = 0;
    float illumination = 1.f;
    RaySettings rays;
    Imaging imaging;
    int plateMaterial = 0, cncMaterial = 0;
};

// Renderer IPC: same numeric values as SimMaster.Physics.RobotLedState and props.hlsli.
enum class RobotLedState { Normal, Buff, Invulnerable, Offline, Off, Warning, Healing, Respawning, Penalty };

struct RobotRenderState {
    std::string id;
    std::string profileId;
    std::vector<float> jointPositions;
    int team = 0; // 0 = Red, 1 = Blue
    bool visible = true;
    bool lightsOn = true;
    bool hidePitchInFpv = false;
    bool showHealthBar = false;
    int unitNumber = 3;
    float hp = 200.f;
    float maxHp = 200.f;
    float hpRatio = 1.f;
    float respawnProgress = 0.f;
    RobotLedState ledState = RobotLedState::Normal;
    std::array<float, 3> chassisPos{0.f, 0.20f, 0.f};
    float chassisYaw = 0.f;
    float chassisPitch = 0.f;
    float chassisRoll = 0.f;
    std::map<std::string, std::array<float, 12>> linkMatrices;
};

inline constexpr unsigned MaxRestingSlots = 1500;

struct ProjectileRenderState {
    float spawnClockSec = 0.f;
    std::array<float, 3> velocity{};
    float impactAge = -1.f;
    std::array<float, 3> position{};
    float radius = 0.0085f;
    float ageSeconds = 0.f;
    float restingAgeSeconds = 0.f;
    bool sleeping = false;
};

struct DebugIndicatorLine {
    std::array<float, 3> p0{};
    std::array<float, 3> p1{};
    std::array<float, 4> color{};
    float widthPx = 2.f;
    float style = 0.f; // 0 = solid, 1 = dashed, 2 = glowing node
};

struct ArenaAsset;

class Scene {
  public:
    struct ProgressInfo {
        std::string stage;
        std::string label;
        int percent = 0;
        int current = 0;
        int total = 0;
        bool coldCompile = false;
    };
    using ProgressFn = std::function<void(const ProgressInfo &)>;

    Scene(Diligent::IRenderDevice *, Diligent::IDeviceContext *, Diligent::TEXTURE_FORMAT colorFormat,
          const std::filesystem::path &arenaPath, Quality quality,
          const std::filesystem::path &robotRoot = {}, const ProgressFn &onProgress = {},
          uint64_t dedicatedVramBytes = 0, const std::filesystem::path &cacheDir = {});
    ~Scene();

    void preloadArenas(const std::vector<std::filesystem::path> &arenaPaths);
    double switchArena(const std::filesystem::path &arenaPath);
    void draw(Diligent::ITextureView *target, Diligent::ITextureView *depth, unsigned w, unsigned h,
              const Camera &, int view, const CameraProfile &, const PropState &, const IndustrialView *sensor = nullptr);
    void display(Diligent::ITextureView *source, Diligent::ITextureView *target);
    static QualityLimits limits(Diligent::IRenderDevice *, Diligent::TEXTURE_FORMAT);
    void quality(Quality quality);
    void onRayFailure(std::function<void(const std::string &)> callback);
    void rays(int mode, const ProgressFn &onProgress = {});
    void setFullResRt(bool enabled);
    void setRobots(std::vector<RobotRenderState> robots);
    std::vector<std::string> drawnRobotProfiles() const;
    void setRenderClock(float seconds);
    void resetResting();
    void setRestingSlot(unsigned slot, const ProjectileRenderState &shot);
    void setProjectiles(std::vector<ProjectileRenderState> projectiles);
    void setDebugLines(std::vector<DebugIndicatorLine> lines);
    void warmup(unsigned width, unsigned height, bool trace);
    void resetHistory();
    bool hasOfficialProps() const;
    bool hasVenue() const;
    const std::string &arenaId() const;
    size_t triangleCount() const;
    size_t rayTriangleCount() const;
    void setStartupProgressCallback(ProgressFn onProgress);
    bool isColdShaderCompile() const;
    void flushShaderCache();

  private:
    struct Impl;
    std::unique_ptr<Impl> impl;
};
