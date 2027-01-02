#pragma once
#include "Common/interface/RefCntAutoPtr.hpp"
#include "Graphics/GraphicsEngine/interface/DeviceContext.h"
#include "Graphics/GraphicsEngine/interface/Query.h"
#include "Graphics/GraphicsEngine/interface/RenderDevice.h"
#include "platform/platform.hpp"
#include "props.hpp"
#include "frame_state.hpp"
#include "quality.hpp"
#include <array>
#include <filesystem>
#include <functional>
#include <map>
#include <memory>
#include <string>
#include <vector>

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

    double switchArena(const std::filesystem::path &arenaPath);
    void draw(Diligent::ITextureView *target, Diligent::ITextureView *depth, unsigned w, unsigned h,
              const Camera &, int view, const CameraProfile &, const PropState &, const IndustrialView *sensor = nullptr,
              bool secondary = false);
    void display(Diligent::ITextureView *source, Diligent::ITextureView *target);
    static QualityLimits limits(Diligent::IRenderDevice *, Diligent::TEXTURE_FORMAT);
    void quality(Quality quality);
    void onRayFailure(std::function<void(const std::string &)> callback);
    void rays(int mode, const ProgressFn &onProgress = {});
    void setFullResRt(bool enabled);
    void setRobots(std::vector<RobotRenderState> robots);
    void setSensorOwner(std::string owner);
    bool hasRobot(const std::string &id) const;
    void setRenderClock(double seconds);
    void resetResting();
    void setRestingSlot(unsigned slot, const ProjectileRenderState &shot);
    void setRestingRange(unsigned first, const ProjectileRenderState *shots, unsigned count);
    void setProjectiles(std::vector<ProjectileRenderState> projectiles);
    void warmup(unsigned width, unsigned height, bool trace, const std::string &venueId);
    void resetHistory();
    void releaseCamera();
    bool hasOfficialProps() const;
    bool hasVenue() const;
    const std::string &arenaId() const;
    size_t triangleCount() const;
    size_t rayTriangleCount() const;
    void setStartupProgressCallback(ProgressFn onProgress);
    bool isColdShaderCompile() const;
    void flushShaderCache();

  private:
    void selectVenue(const std::string &venueId);
    struct Impl;
    std::unique_ptr<Impl> impl;
    std::unique_ptr<Impl> cameraView;
};
