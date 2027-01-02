#pragma once
#include "scene.hpp"
#include "props_mjcf.hpp"
#include "groups.hpp"
#include <array>
#include <filesystem>
#include <functional>
#include <map>
#include <string>
#include <vector>

struct Material {
    std::array<float, 4> base{}, emission{}, factors{}, animation{};
    std::array<int, 4> maps{};
    bool alphaBlend = false;
    bool alphaCutout = false;
};

struct Primitive {
    unsigned first, count, material;
    bool venue = false, visible = true;
    std::array<float, 3> center{}, extent{};
};

struct HitSurface {
    std::array<float, 3> normal;
    unsigned material;
};

struct RayMesh {
    std::vector<unsigned> indices;
    std::vector<HitSurface> surfaces;
};

struct ArmorEmitter {
    std::array<float, 3> position{};
    float area = 0;
    std::array<float, 3> radiance{};
    float coverage = 1.f;
    std::array<float, 3> outward{};
    float padding = 0;
    std::array<float, 4> animation{};
};

struct RobotLocalLight {
    size_t nodeIndex = 0;
    std::array<float, 3> position{};
    float area = 0.f;
    float halfWidth = 0.f;
    std::array<float, 3> lateral{0.f, 0.f, 1.f};
    std::array<float, 3> outward{};
};

struct RobotNodeAsset {
    std::string name;
    int parent = -1;
    std::array<float, 3> restTranslation{};
    int jointIndex = -1;
    std::array<float, 4> axis{};
    float jointScale = 1.f, restValue = 0.f;
    bool slide = false, hideInFpv = false;
    std::vector<Primitive> draws;
    std::vector<Primitive> transparentDraws;
    RayMesh rayMesh;
};

struct RobotRig {
    size_t firstNode = 0, nodeCount = 0;
    float baseHeight = .2f, bodyHeight = .568f;
    // Four armor plates, rear health strip and two corner indicators on their own moving links.
    std::array<RobotLocalLight, 7> localLights{};
};

struct RobotAsset {
    bool loaded = false;
    std::map<std::string, RobotRig> profiles;
    std::vector<RobotNodeAsset> nodes;
    size_t triangleCount = 0;
    size_t rayTriangleCount = 0;
};

inline constexpr unsigned MaxDynamicRobots = 64;
inline constexpr unsigned MaxRobotBonesPerRobot = 28;
inline constexpr unsigned MaxBoneSlots = 1 + MaxDynamicRobots * MaxRobotBonesPerRobot;
inline constexpr unsigned MaxDynamicLights = 7 * MaxDynamicRobots;
inline constexpr unsigned LightGridW = 40;
inline constexpr unsigned LightGridH = 24;
inline constexpr float LightGridOriginX = -20.f;
inline constexpr float LightGridOriginZ = -12.f;


using LoadProgressCallback = std::function<void(const std::string &stage, const std::string &label, int percent)>;

struct RobotGpuAsset {
    RobotAsset robot;
    unsigned vertexCount = 0;
    Diligent::RefCntAutoPtr<Diligent::IBuffer> vertices, indices;
    std::vector<Diligent::RefCntAutoPtr<Diligent::ITexture>> textures;
    std::vector<Material> materials;

    void load(Diligent::IRenderDevice *, Diligent::IDeviceContext *, const std::filesystem::path &robotRoot,
              Diligent::ITexture *atlas, const LoadProgressCallback &onProgress = {});
};

struct VenueGpuAsset {
    bool loaded = false;
    unsigned vertexCount = 0;
    size_t venueTriangles = 0;
    size_t venueRayTriangles = 0;
    Diligent::RefCntAutoPtr<Diligent::IBuffer> vertices, indices;
    std::vector<Diligent::RefCntAutoPtr<Diligent::ITexture>> textures;
    std::vector<Material> materials;
    std::vector<Primitive> draws;
    std::vector<Primitive> transparentDraws;
    RayMesh venueRayMesh;

    void load(Diligent::IRenderDevice *, Diligent::IDeviceContext *, const std::filesystem::path &venueGlb,
              const LoadProgressCallback &onProgress = {});
};

struct SharedRenderAssets {
    Diligent::RefCntAutoPtr<Diligent::ITexture> environment, armorAtlas;
    std::array<float, 6> armorCoverage{};
    VenueGpuAsset venue;
    RobotGpuAsset robot;

    SharedRenderAssets(Diligent::IRenderDevice *, Diligent::IDeviceContext *,
                       const std::filesystem::path &initialArenaPath,
                       const std::filesystem::path &robotRoot,
                       const LoadProgressCallback &onProgress = {});
};

struct ArenaAsset {
    std::string arenaId;
    int floorPrintMap = -1;
    // Dominant upward PVC plane on either side of the field centre (normal, offset).
    std::array<std::array<float, 4>, 2> courtPlanes{};
    render::mjcf::Assembly propAssembly;
    bool assembled = false;
    bool hasVenue = false;
    float arenaHalfW = 14.f;
    float arenaHalfD = 7.5f;
    float floorBaseY = -0.265f;
    std::vector<ArmorEmitter> propLights;
    std::array<RayMesh, PropTransformCount> rayMeshes;
    unsigned vertexCount = 0;
    size_t totalTriangles = 0;
    size_t totalRayTriangles = 0;
    Diligent::RefCntAutoPtr<Diligent::IBuffer> vertices, indices;
    Diligent::RefCntAutoPtr<Diligent::IBuffer> emitters, lightCells;
    std::vector<Diligent::RefCntAutoPtr<Diligent::ITexture>> textures;
    std::vector<Material> materials;
    std::vector<Primitive> draws;
    std::vector<Primitive> cutoutDraws;
    std::vector<Primitive> shadowDraws;
    std::vector<Primitive> movingDraws;
    std::vector<Primitive> transparentDraws;

    ArenaAsset(Diligent::IRenderDevice *, Diligent::IDeviceContext *, const std::filesystem::path &,
               const SharedRenderAssets &shared, const LoadProgressCallback &onProgress = {});
};
