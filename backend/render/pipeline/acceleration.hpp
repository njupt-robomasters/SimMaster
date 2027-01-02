#pragma once
#include "asset.hpp"
#include <array>
#include <vector>

struct RobotBlasInstance {
    unsigned nodeIndex = 0;
    unsigned robotIndex = 0;
    uint8_t mask = 0x01;
    Diligent::InstanceMatrix transform{};
};

struct SharedAcceleration {
    bool built = false;
    Diligent::RefCntAutoPtr<Diligent::IBottomLevelAS> venueBlas;
    std::vector<HitSurface> venueHits;
    std::vector<std::array<float, 12>> venuePalette;

    std::vector<Diligent::RefCntAutoPtr<Diligent::IBottomLevelAS>> robotBottom;
    std::vector<unsigned> robotNodeToBlas;
    std::vector<unsigned> robotBlasLocalSurfaceOffset;
    std::vector<HitSurface> robotHits;
    std::vector<std::array<float, 12>> robotPalette;

    void ensureBuilt(Diligent::IRenderDevice *, Diligent::IDeviceContext *, SharedRenderAssets &);
};

struct Acceleration {
    Acceleration(Diligent::IRenderDevice *, Diligent::IDeviceContext *, const ArenaAsset &,
                 const SharedAcceleration &);
    void refit(Diligent::IDeviceContext *,
               const std::array<Diligent::InstanceMatrix, PropTransformCount> &, bool stadium,
               const std::vector<RobotBlasInstance> &robotInstances = {});
    void forceRebuild() { built = false; }
    Diligent::RefCntAutoPtr<Diligent::ITopLevelAS> top;
    Diligent::RefCntAutoPtr<Diligent::IBuffer> surfaces, materials;

  private:
    std::array<Diligent::RefCntAutoPtr<Diligent::IBottomLevelAS>, PropTransformCount> bottom;
    std::vector<Diligent::RefCntAutoPtr<Diligent::IBottomLevelAS>> robotBottom;
    std::vector<unsigned> robotNodeToBlas;
    std::vector<uint32_t> robotBlasLocalSurfaceOffset;
    uint32_t robotHitsBase = 0;
    unsigned robotBlasCount = 0;
    unsigned propInstanceCount = 0;
    unsigned maxInstanceCount = 0;
    std::vector<Diligent::TLASBuildInstanceData> instances;
    std::vector<std::string> instanceNames;
    std::vector<unsigned> groups;
    Diligent::RefCntAutoPtr<Diligent::IBuffer> instanceBuffer, scratch;
    bool built = false;
};
