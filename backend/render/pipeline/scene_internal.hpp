#pragma once
#include "acceleration.hpp"
#include "asset.hpp"
#include "logger.hpp"
#include "scene.hpp"
#include "shader_cache.hpp"

#include <array>
#include <filesystem>
#include <map>
#include <memory>
#include <string>
#include <tuple>
#include <vector>

namespace render::scene_detail {

using Vec = std::array<float, 4>;
using InstanceMatrix = Diligent::InstanceMatrix;

struct Pose {
    Vec eye, right, up, forward;
};

struct Frame {
    Pose now, previous;
    Vec lens, settings, optics, temporal;
    std::array<Vec, 3 * PropTransformCount> propTransforms, previousPropTransforms;
    std::array<Vec, 2> energyState, towerState, coreState, overrides;
    Vec propClock, shutterParams, renderClockSec;
    Vec rayCount, rayMix, colorGrade, cameraFx;
    std::array<Vec, 2> deviceLights, bladeState;
    Vec arenaBounds;
    Vec arenaCenter; // centerX, centerZ, 0, 0
    Vec dynamicLightMeta;
    std::array<Vec, MaxDynamicLights> dynamicLightPos;
    std::array<Vec, MaxDynamicLights> dynamicLightDir;
    std::array<Vec, MaxDynamicRobots> robotLeds; // team, armor power, rear strip fraction, RobotLedState
    std::array<Vec, MaxDynamicRobots> robotArmor; // one-based atlas tile and linear coverage
    Vec clipPlanes;
    Vec frameMeta;                               // calibrated camera, msaa sample count, 0, 0
};

struct MirrorInstance {
    Diligent::Uint32 bone;
    Vec base, emission, animation;
};

struct MirrorCommand {
    Diligent::Uint32 count, first;
};

struct BoneSlotGpu {
    Vec cur[3];
    Vec prev[3];
    Vec meta; // x = robot index, y = moved flag
};

struct ProjectileGpu {
    Vec positionAndRadius;
    Vec velocity;
    Vec colorAndIntensity;
    Vec state;
};

struct RobotDrawItem {
    const Primitive *primitive = nullptr;
    unsigned boneSlot = 0;
};

struct Pass {
    Diligent::RefCntAutoPtr<Diligent::IPipelineState> pipeline;
    Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding> resources;
};

inline constexpr auto kTransition = Diligent::RESOURCE_STATE_TRANSITION_MODE_TRANSITION;
#ifndef NDEBUG
inline constexpr Diligent::DRAW_FLAGS kDrawFlags = Diligent::DRAW_FLAG_VERIFY_ALL;
#else
inline constexpr Diligent::DRAW_FLAGS kDrawFlags = Diligent::DRAW_FLAG_NONE;
#endif
inline constexpr Diligent::TEXTURE_FORMAT kGbufFormats[5] = {
    Diligent::TEX_FORMAT_RGBA8_UNORM,
    Diligent::TEX_FORMAT_RGBA16_FLOAT,
    Diligent::TEX_FORMAT_R32_FLOAT,
    Diligent::TEX_FORMAT_RG16_FLOAT,
    Diligent::TEX_FORMAT_RGBA16_FLOAT,
};
inline constexpr const char *kGbufNames[5] = {"Albedo", "Normals", "DepthZ", "Velocity", "Glow"};

inline void setResource(Diligent::IShaderResourceBinding *r, const char *name, Diligent::IDeviceObject *obj,
                        Diligent::SHADER_TYPE stage = Diligent::SHADER_TYPE_PIXEL) {
    if (auto *var = r->GetVariableByName(stage, name))
        var->Set(obj, Diligent::SET_SHADER_RESOURCE_FLAG_ALLOW_OVERWRITE);
}

inline Diligent::ITextureView *srvOf(Diligent::ITexture *t) {
    return t->GetDefaultView(Diligent::TEXTURE_VIEW_SHADER_RESOURCE);
}

Pose cameraPose(const Camera &c);
InstanceMatrix identityMatrix();
InstanceMatrix translation(float x, float y, float z);
InstanceMatrix rotationXOrigin(float angle);
InstanceMatrix rotationYOrigin(float angle);
InstanceMatrix rotationZOrigin(float angle);
InstanceMatrix rotationAxis(Vec pivot, Vec axis, float angle);
InstanceMatrix compose(const InstanceMatrix &parent, const InstanceMatrix &local);
InstanceMatrix chassisPoseMatrix(const std::array<float, 3> &pos, const std::array<float, 4> &quat);
std::array<InstanceMatrix, PropTransformCount> computePropTransforms(const PropState &props, const ArenaAsset &arena);
void packPropTransforms(const std::array<InstanceMatrix, PropTransformCount> &source,
                        std::array<Vec, 3 * PropTransformCount> &destination);

} // namespace render::scene_detail

struct Scene::Impl {
    using Vec = render::scene_detail::Vec;
    using Pose = render::scene_detail::Pose;
    using Frame = render::scene_detail::Frame;
    using BoneSlotGpu = render::scene_detail::BoneSlotGpu;
    using RobotDrawItem = render::scene_detail::RobotDrawItem;
    using ProjectileGpu = render::scene_detail::ProjectileGpu;
    using Pass = render::scene_detail::Pass;

    struct MaterialBindings {
        std::vector<Diligent::RefCntAutoPtr<Diligent::IBuffer>> materialBuffers;
        std::vector<Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding>> materials;
        std::vector<Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding>> rtMaterials;
        std::vector<Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding>> shadowMaterials;
        std::vector<Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding>> depthMaterials;
        std::vector<Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding>> depthPreMaterials;
        std::vector<Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding>> depthPreCutoutMaterials;
        std::vector<Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding>> cadMaterials;
        std::vector<Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding>> forwardMaterials;
        std::array<std::vector<Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding>>, 2> tracedMaterials;

        void clearPassBindings(bool includeCore = false) {
            if (includeCore) {
                materials.clear();
                rtMaterials.clear();
            }
            shadowMaterials.clear();
            depthMaterials.clear();
            depthPreMaterials.clear();
            depthPreCutoutMaterials.clear();
            cadMaterials.clear();
            releaseLighting();
        }

        void releaseLighting() {
            forwardMaterials.clear();
            for (auto &slot : tracedMaterials) slot.clear();
        }
    };

    struct ArenaCacheEntry {
        std::string arenaId;
        std::filesystem::path path;
        std::shared_ptr<ArenaAsset> asset;
        std::shared_ptr<Acceleration> acceleration;
        MaterialBindings bindings;
        Diligent::RefCntAutoPtr<Diligent::IBuffer> activeEmitters, activeLightCells;
    };

    struct RayBuffers {
        Diligent::RefCntAutoPtr<Diligent::ITexture> visibility, specular, diffuse;
    };

    struct SampleTargets {
        Diligent::RefCntAutoPtr<Diligent::ITexture> color, depth;
        Pass resolve;
    };

    Diligent::IRenderDevice *dev;
    Diligent::IDeviceContext *ctx;
    Diligent::TEXTURE_FORMAT colorFormat;
    Impl *parent = nullptr;
    std::shared_ptr<render::ShaderPsoCache> shaderCache;
    Scene::ProgressFn startupProgress;
    int startupLastPercent = 0;
    std::unique_ptr<SharedRenderAssets> resident;
    SharedRenderAssets &shared;
    SharedAcceleration sharedAccel;
    MaterialBindings venueBindings;
    MaterialBindings robotBindings;
    std::map<std::string, std::unique_ptr<ArenaCacheEntry>> arenaCache;
    ArenaCacheEntry *active = nullptr;
    bool keepHeavyArenaCached = true;
    Acceleration *accel = nullptr;
    int rt = 0;
    bool rayFailed = false;
    std::function<void(const std::string &)> rayFailure;
    void disableRays(const std::string &reason);
    template <typename Init> void initializeRays(Init init) {
        if (rayFailed) return;
        try {
            init();
        } catch (const std::exception &error) {
            disableRays(error.what());
        }
    }
    unsigned sequence = 0;
    Pass mirror;
    Diligent::RefCntAutoPtr<Diligent::IBuffer> mirrorConstants, mirrorInstances;
    std::vector<render::scene_detail::MirrorInstance> mirrorInstancesCpu;
    std::vector<render::scene_detail::MirrorCommand> mirrorCommandsCpu;
    double mirrorTime = -1.0;
    Vec mirrorLens{};
    float mirrorLightCount = 0.f;
    std::array<Vec, MaxDynamicRobots> mirrorLeds{};
    Diligent::RefCntAutoPtr<Diligent::ITexture> courtReflection, mirrorDepth;
    Pass trace, compactLights;
    bool lightCellsDirty = true;
    std::array<Vec, 2> lastLightEnergy{}, lastLightTower{}, lastLightCore{}, lastLightOverrides{}, lastLightDevice{}, lastLightBlade{};
    Vec lastLightPropClock{};
    float lastLightTime = -1.f;
    std::array<Diligent::InstanceMatrix, PropTransformCount> lastLightTransforms{};
    bool hasLastLightState = false;
    Diligent::RefCntAutoPtr<Diligent::ITexture> surfaceNoise;
    std::array<Pass, 2> filters;
    std::array<Pass, 2> deferred;
    Pass rasterDeferred;
    RayBuffers raw, filtered[2];
    Diligent::RefCntAutoPtr<Diligent::ITexture> guide[2], multisample, multisampleDepth;
    Quality quality;
    unsigned outWidth = 0, outHeight = 0;
    unsigned width = 0, height = 0;
    unsigned rtWidth = 0, rtHeight = 0;
    unsigned shadowSize = 2048;
    bool fullResRt = false;
    Diligent::TEXTURE_FORMAT forwardFormat = Diligent::TEX_FORMAT_RGBA16_FLOAT;
    bool shadowReady = false, history = false;
    uint64_t robotGen = 0, shadowRobotGen = 0;
    std::array<Diligent::InstanceMatrix, PropTransformCount> lastShadowTransforms{};
    unsigned hiddenVenueLayers = 0;
    Pose prior{};
    std::array<Diligent::InstanceMatrix, PropTransformCount> priorPropTransforms{};
    Diligent::RefCntAutoPtr<Diligent::IBuffer> frame;
    Diligent::RefCntAutoPtr<Diligent::IBuffer> boneBuffer;
    Diligent::RefCntAutoPtr<Diligent::IBuffer> instanceSlotBuffer;
    Diligent::RefCntAutoPtr<Diligent::IBuffer> projectileBuffer;
    Diligent::RefCntAutoPtr<Diligent::IBuffer> restingBuffer;
    double renderClockSec = 0.0;
    double clockOriginSec = -1.0;
    unsigned restingCount = 0;
    std::vector<ProjectileGpu> restingCpu;
    unsigned restingDirtyMin = MaxRestingSlots;
    unsigned restingDirtyMax = 0;
    std::vector<ProjectileRenderState> projectiles;
    std::array<float, 2> lastLabShadowCenter{0.f, 0.f};
    std::vector<RobotRenderState> robots;
    std::string activeSensorOwner;
    std::vector<BoneSlotGpu> frameBoneSlots;
    std::vector<Diligent::InstanceMatrix> priorBoneTransforms;
    bool hasPriorBones = false;
    std::vector<RobotDrawItem> frameRobotOpaqueDraws;
    std::vector<RobotDrawItem> frameRobotTransparentDraws;
    std::vector<RobotBlasInstance> frameRobotBlas;
    Pass geometry, geometryRt, depthOnly, depthPrePass, depthPreCutout, shadowPass, light, lightCutout, transparent, meterPass, output;
    Pass forward, forwardCutout, debug, displayPass, resolvePass, studioFloor;
    Pass projectilePass, restingPass;
    struct BloomMip {
        Pass reduce, reconstruct;
        Diligent::RefCntAutoPtr<Diligent::ITexture> highlights, filtered;
    };
    std::array<BloomMip, 5> bloomMips;
    Pass ssaoPass, ssaoBlurH, ssaoBlurV, smaaEdgePass, smaaWeightPass, smaaBlendPass;
    Pass easuPass, rcasPass;
    Diligent::IDeviceObject *displayBoundSource = nullptr;
    Diligent::ITexture *smaaBoundSource = nullptr;
    Diligent::ITexture *easuBoundSource = nullptr;
    unsigned depthPreSamples = 0;
    Diligent::RefCntAutoPtr<Diligent::ITexture> mapped, smaaOut, upscaled, gbufDepth;
    Diligent::RefCntAutoPtr<Diligent::ITexture> ssaoRaw, ssaoBlurTmp, ssaoFiltered, smaaEdges, smaaBlend;
    Diligent::RefCntAutoPtr<Diligent::ITexture> gbuf[5], hdr, meter, bloom, shadow, fixedShadow;
    std::map<std::string, Diligent::RefCntAutoPtr<Diligent::IShader>> shaders;
    std::map<std::tuple<std::string, unsigned, unsigned, int, bool, bool>, Diligent::RefCntAutoPtr<Diligent::IPipelineState>> pipelines;
    std::map<std::pair<bool, unsigned>, SampleTargets> targets;
    std::array<Vec, 6> planes{};
    static constexpr unsigned kProfPasses = 7;
    static constexpr unsigned kProfRing = 4;
    bool gpuProfReady = false;
    std::array<std::array<Diligent::RefCntAutoPtr<Diligent::IQuery>, kProfPasses>, kProfRing> profQueries{};
    std::array<bool, kProfRing> profRecorded{};
    std::array<std::array<bool, kProfPasses>, kProfRing> profUsed{};
    unsigned profRingIdx = 0;
    unsigned profLogCounter = 0;
    std::array<double, kProfPasses> profAccumMs{};
    unsigned profSamples = 0;

    Impl(Diligent::IRenderDevice *d, Diligent::IDeviceContext *c, Diligent::TEXTURE_FORMAT fmt,
         const std::filesystem::path &initialArenaPath, Quality q, const std::filesystem::path &robotRoot,
         const ProgressFn &onProgress, uint64_t dedicatedVramBytes, const std::filesystem::path &cacheDir);

    explicit Impl(Impl &source);
    void switchVenue(std::string_view id);
    void releaseLightingBindings();
    ArenaAsset &activeArena() const { return *active->asset; }
    Diligent::TEXTURE_FORMAT activeSurfaceFormat() const;
    unsigned desiredShadowSize(int shadowQuality) const;
    std::pair<unsigned, unsigned> desiredInternalSize(unsigned ow, unsigned oh) const;
    std::pair<unsigned, unsigned> desiredRtSize(unsigned w, unsigned h, int mode) const;
    void upscaleTo(Diligent::ITexture *sourceTex, Diligent::ITextureView *target, bool skipSharpen);

    // scene_passes.cpp: shader/pipeline/target management & pass binding
    Diligent::RefCntAutoPtr<Diligent::ITexture> texture(const char *name, unsigned w, unsigned h,
                                                        Diligent::TEXTURE_FORMAT fmt, Diligent::BIND_FLAGS flags,
                                                        unsigned samples = 1);
    Diligent::RefCntAutoPtr<Diligent::IShader> shader(Diligent::SHADER_TYPE stage, const char *entry);
    void compileShaderBatch(const std::vector<std::pair<Diligent::SHADER_TYPE, const char *>> &entries,
                            int basePercent, int spanPercent);
    Pass make(const char *vsName, const char *psName, const Diligent::TEXTURE_FORMAT *fmt, unsigned count,
              bool depth, bool mesh, bool blend = false, unsigned samples = 1, bool depthEqual = false,
              bool alphaToCoverage = false);
    Pass compute(const char *entry, bool ray = false);
    void bind(Pass &p);
    void createMaterialConstantBuffers(const std::vector<Material> &srcMats, MaterialBindings &dst);
    void bindCoreMaterialsFor(const std::vector<Material> &srcMats,
                              const std::vector<Diligent::RefCntAutoPtr<Diligent::ITexture>> &srcTex,
                              MaterialBindings &dst);
    void bindCoreMaterials();
    void clearAllMaterialPassBindings(bool includeCore = false);
    void allocateReflection();
    void rebindCourtReflection();
    void drawReflection(const Frame &f);
    void ensureVertexOnlyBindings(Pass &pass, MaterialBindings &mb,
                                  std::vector<Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding>> &dst);
    void ensureDepthOnly();
    void ensureGeometryRt();
    void ensureShadowPass();
    Diligent::ITexture *activeShadowTexture();
    void initSurfaceNoise();
    void ensureDebugPass();
    void ensureDisplayPass();
    void ensureStudioFloor();
    void ensureDepthPrePass(unsigned samples);
    void ensureForwardPassFor(Pass &pass, const std::vector<Material> &srcMats,
                              const std::vector<Diligent::RefCntAutoPtr<Diligent::ITexture>> &srcTex,
                              MaterialBindings &mb);
    void ensureForwardPass(Pass &pass);
    void ensurePostPasses();
    void drawBloom();
    void setViewport(unsigned vw, unsigned vh);
    void releaseSsaoResources();
    void ensureSsaoPasses();
    void releaseSmaaResources();
    void ensureSmaaPasses(Diligent::ITexture *sourceTex);
    void ensureLightPassFor(const std::vector<Material> &srcMats,
                            const std::vector<Diligent::RefCntAutoPtr<Diligent::ITexture>> &srcTex,
                            MaterialBindings &mb);
    void ensureLightPass();
    void bindForwardInputsFor(MaterialBindings &mb);
    void bindForwardInputs();
    void prepareDeferred(Pass &lighting);
    void ensureRasterDeferred();
    void bindTraceInputs();
    void ensureTracedMaterialsFor(const std::vector<Material> &srcMats,
                                  const std::vector<Diligent::RefCntAutoPtr<Diligent::ITexture>> &srcTex,
                                  MaterialBindings &mb);
    void ensureTracedMaterials();
    void select(Quality next);
    void changeQuality(Quality next);
    void resize(unsigned ow, unsigned oh);
    void bindRayComputeResources();
    static constexpr const char *rayShaders[] = {"TraceCS", "CompactLightCellsCS", "FilterCS"};
    void rayTargets();
    void dispatchBound(Pass &pass, unsigned w, unsigned h);
    void allocateGeometry(unsigned w, unsigned h);
    void allocateDepthNormals(unsigned w, unsigned h);
    void fullscreen(Pass &pass, Diligent::ITextureView *target);

    // scene_robots.cpp: robot skeletal evaluation, GPU bone upload & draw submission
    void initRobotBuffers();
    void initProjectileBuffers();
    void flushRestingBuffer();
    bool prepareRobotsForFrame(Frame &f, const IndustrialView *sensor,
                               const std::vector<RobotRenderState> &robotList);
    void drawRobotParts(const std::vector<RobotDrawItem> &items, Pass &pass,
                        const std::vector<Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding>> *bindings = nullptr,
                        bool cull = true);
    void ensureProjectilePass(Pass &pass, bool resting);
    void drawProjectiles(Diligent::ITextureView *target, Diligent::ITextureView *depth, bool resting,
                         const std::vector<ProjectileRenderState> &projectileList);

    // scene.cpp: arena cache, culling, world drawing & frame orchestration
    bool isColdShaderCompile() const;
    void reportStartupProgress(const std::string &stage, const std::string &label, int percent,
                               int current = 0, int total = 0);
    LoadProgressCallback makeArenaProgressAdapter(int basePercent, int spanPercent);
    ArenaCacheEntry *loadOrGetArena(const std::filesystem::path &arenaPath, const ProgressFn &onProgress = {});
    void ensureEntryAcceleration(ArenaCacheEntry &entry, const ProgressFn &onProgress = {});
    double switchArena(const std::filesystem::path &arenaPath);
    bool outside(const Primitive &part, const Diligent::InstanceMatrix &matrix) const;
    void drawParts(const std::vector<Primitive> &parts, const std::vector<Material> &srcMats, Pass &pass,
                   const std::vector<Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding>> *bindings = nullptr,
                   bool skipCutout = false);
    void draw(Diligent::ITextureView *target, Diligent::ITextureView *depth, unsigned w, unsigned h,
              const Camera &cam, int view, const CameraProfile &optics, const PropState &props,
              const IndustrialView *sensor = nullptr,
              const std::vector<RobotRenderState> *robotsOverride = nullptr,
              const std::vector<ProjectileRenderState> *projectilesOverride = nullptr);
};
