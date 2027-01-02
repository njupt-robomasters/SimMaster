#include "scene_internal.hpp"
#include "shader.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <stdexcept>

using namespace Diligent;
using namespace render::scene_detail;
namespace fs = std::filesystem;

namespace {

constexpr float kCameraPresets[][7] = {
    {18.4f, 8.55f, -13.7f, 1.8f, .38f, -.4f, 1.75f},
    {0, 24.f, -12.f, 0, .30f, -1.15f, 2.61f},
    {0, 8.62f, 0, 0, 0, 0, .98f},
    {8.08f, .92f, 0, 11.55f, .57f, 0, 3.05f},
    {9.3f, 2.5f, 4.3f, 12.6f, 1.1f, 6.7f, 2.04f},
    {3.3f, 2.24f, 3.35f, .05f, 2.18f, 0, 2.04f},
    {-2.005f, 1.36f, 5.722f, -3.08f, 1.02f, 3.86f, 1.75f},
    {1.8f, 1.0f, 1.2f, .35f, .7f, .1f, 1.75f},
    {6.71f, .49f, 1.52f, 6.f, .20f, 2.20f, 1.75f},
    {5.72f, .51f, 2.13f, 4.50f, .19f, 2.20f, 1.75f},
    {4.78f, .51f, 2.27f, 6.f, .19f, 2.20f, 1.75f}};

bool isHeavyArenaId(const std::string &id) {
    return id == "rmuc2027_7v7";
}

} // namespace

void Camera::preset(int i) {
    const int idx = std::clamp(i, 1, 11) - 1;
    const auto p = kCameraPresets[idx];
    focal = p[6];
    pos = {p[0], p[1], p[2]};
    const float x = p[3] - p[0], z = p[5] - p[2];
    yaw = i == 3 ? 3.14159265f : std::atan2(x, z);
    pitch = std::atan2(p[4] - p[1], std::hypot(x, z));
}

void Camera::presetWithFov(int i, float fovDeg) {
    const int idx = std::clamp(i, 1, 11) - 1;
    const auto p = kCameraPresets[idx];
    setFovDeg(fovDeg);
    const float presetFocal = std::max(0.25f, p[6]);
    const float scale = std::clamp(focal / presetFocal, 0.45f, 1.35f);
    pos = {
        p[3] + (p[0] - p[3]) * scale,
        std::max(0.45f, p[4] + (p[1] - p[4]) * scale),
        p[5] + (p[2] - p[5]) * scale};
    const float x = p[3] - pos[0], z = p[5] - pos[2];
    yaw = i == 3 ? 3.14159265f : std::atan2(x, z);
    pitch = std::atan2(p[4] - pos[1], std::hypot(x, z));
}

void Camera::setFovDeg(float fovDeg) {
    const float rad = std::clamp(fovDeg, 35.f, 110.f) * 0.01745329252f;
    focal = 1.f / std::tan(rad * 0.5f);
}

void Camera::update(const render::platform::InputState &in, float dt) {
    if (!std::isfinite(dt) || dt <= 0.f) return;
    yaw -= in.dx * .003f;
    pitch = std::clamp(pitch - in.dy * .003f, -1.57079633f, 1.57079633f);
    speed = std::clamp(speed + in.wheel, 1.f, 10.f);
    const float forward = int(in.w) - int(in.s), right = int(in.d) - int(in.a);
    Vec delta{std::sin(yaw) * forward - std::cos(yaw) * right, float(int(in.rise) - int(in.descend)),
              std::cos(yaw) * forward + std::sin(yaw) * right, 0};
    const float length = std::hypot(delta[0], delta[1], delta[2]);
    if (length > 0)
        for (int i = 0; i < 3; ++i) pos[i] = std::clamp(pos[i] + delta[i] * speed * dt / length, -500.f, 500.f);
}

bool Scene::Impl::isColdShaderCompile() const {
    return !shaderCache || shaderCache->isCold();
}

void Scene::Impl::reportStartupProgress(const std::string &stage, const std::string &label, int percent,
                                        int current, int total) {
    if (!startupProgress) return;
    const int clamped = stage == "ready" ? 100 : std::clamp(percent, 0, 99);
    startupLastPercent = std::max(startupLastPercent, clamped);
    Scene::ProgressInfo info;
    info.stage = stage;
    info.label = label;
    info.percent = startupLastPercent;
    info.current = current;
    info.total = total;
    info.coldCompile = isColdShaderCompile();
    startupProgress(info);
}

LoadProgressCallback Scene::Impl::makeArenaProgressAdapter(int basePercent, int spanPercent) {
    if (!startupProgress) return {};
    return [this, basePercent, spanPercent](const std::string &, const std::string &label, int rawPct) {
        const int clampedRaw = std::clamp(rawPct, 0, 100);
        const int mapped = basePercent + (spanPercent * clampedRaw) / 100;
        reportStartupProgress("arenas", label, mapped);
    };
}

Scene::Impl::Impl(IRenderDevice *d, IDeviceContext *c, TEXTURE_FORMAT fmt, const fs::path &initialArenaPath,
                  Quality q, const fs::path &robotRoot, const ProgressFn &onProgress, uint64_t dedicatedVramBytes,
                  const fs::path &cacheDir)
    : dev(d), ctx(c), colorFormat(fmt),
      shaderCache(!cacheDir.empty()
                      ? std::make_shared<render::ShaderPsoCache>(
                            d, cacheDir,
                            render::shaders::digest)
                      : nullptr),
      startupProgress(onProgress),
      resident(std::make_unique<SharedRenderAssets>(d, c, initialArenaPath, robotRoot, makeArenaProgressAdapter(8, 14))),
      shared(*resident),
      keepHeavyArenaCached(dedicatedVramBytes >= 4096ull * 1024ull * 1024ull &&
                           d->GetAdapterInfo().Type != ADAPTER_TYPE_INTEGRATED),
      quality(q), shadowSize(desiredShadowSize(q.shadow)),
      restingCpu(MaxRestingSlots), frameBoneSlots(MaxBoneSlots),
      priorBoneTransforms(MaxBoneSlots, identityMatrix()) {
    const auto shaderStart = std::chrono::steady_clock::now();
    std::vector<std::pair<SHADER_TYPE, const char *>> coreShaders{
        {SHADER_TYPE_PIXEL, "GeometryPS"}, {SHADER_TYPE_VERTEX, "GeometryVS"},
        {SHADER_TYPE_PIXEL, "TransparentPS"},
    };
    if (quality.pbr) {
        if (quality.samples > 1) {
            coreShaders.emplace_back(SHADER_TYPE_PIXEL, "StudioPS");
            coreShaders.emplace_back(SHADER_TYPE_PIXEL, "ResolvePS");
        }
        coreShaders.emplace_back(SHADER_TYPE_VERTEX, "FullVS");
        for (const char *entry : {"MeterPS", "BloomPS", "OutputPS"})
            coreShaders.emplace_back(SHADER_TYPE_PIXEL, entry);
    } else {
        coreShaders.emplace_back(SHADER_TYPE_VERTEX, "ForwardVS");
        coreShaders.emplace_back(SHADER_TYPE_PIXEL, "ForwardPS");
    }
    compileShaderBatch(coreShaders, 22, 34);

    BufferDesc b{};
    b.Size = sizeof(Frame);
    b.BindFlags = BIND_UNIFORM_BUFFER;
    b.Usage = USAGE_DYNAMIC;
    b.CPUAccessFlags = CPU_ACCESS_WRITE;
    dev->CreateBuffer(b, nullptr, &frame);
    if (!frame) throw std::runtime_error("Missing frame buffer");

    initRobotBuffers();
    initProjectileBuffers();
    initSurfaceNoise();

    auto linear = TEX_FORMAT_RGBA16_FLOAT;
    {
        const auto &rgba16 = dev->GetTextureFormatInfoExt(TEX_FORMAT_RGBA16_FLOAT);
        const auto &packed = dev->GetTextureFormatInfoExt(TEX_FORMAT_R11G11B10_FLOAT);
        constexpr auto needed = BIND_RENDER_TARGET | BIND_SHADER_RESOURCE;
        const unsigned hdrMask = rgba16.SampleCounts & 15u;
        if ((packed.BindFlags & needed) == needed && hdrMask != 0u &&
            (packed.SampleCounts & hdrMask) == hdrMask) {
            forwardFormat = TEX_FORMAT_R11G11B10_FLOAT;
        }
    }
    const auto surfaceFormat = activeSurfaceFormat();
    const unsigned samples = quality.samples;

    geometry = make("GeometryVS", "GeometryPS", kGbufFormats, 5, true, true);
    transparent = make("GeometryVS", "TransparentPS", &surfaceFormat, 1, true, true, true, samples);
    meter = texture("Exposure meter", 1, 1, linear, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
    shadow = texture("Light depth", shadowSize, shadowSize, TEX_FORMAT_D32_FLOAT,
                     BIND_DEPTH_STENCIL | BIND_SHADER_RESOURCE);

    if (quality.pbr) {
        meterPass = make("FullVS", "MeterPS", &linear, 1, false, false);
        bloomPass = make("FullVS", "BloomPS", &linear, 1, false, false);
        output = make("FullVS", "OutputPS", &colorFormat, 1, false, false);
        if (samples > 1) {
            resolvePass = make("FullVS", "ResolvePS", &linear, 1, false, false);
            light = make("GeometryVS", "StudioPS", &surfaceFormat, 1, true, true, false, samples, true);
        }
    } else {
        forward = make("ForwardVS", "ForwardPS", &colorFormat, 1, true, true, false, samples, true);
    }

    if (shared.venue.loaded) {
        createMaterialConstantBuffers(shared.venue.materials, venueBindings);
        bindCoreMaterialsFor(shared.venue.materials, shared.venue.textures, venueBindings);
    }
    if (shared.robot.robot.loaded) {
        createMaterialConstantBuffers(shared.robot.materials, robotBindings);
        bindCoreMaterialsFor(shared.robot.materials, shared.robot.textures, robotBindings);
    }

    active = loadOrGetArena(initialArenaPath, onProgress);

    if (dev->GetDeviceInfo().Features.DurationQueries == DEVICE_FEATURE_STATE_ENABLED) {
        bool allOk = true;
        QueryDesc qd{QUERY_TYPE_DURATION};
        for (unsigned r = 0; r < kProfRing; ++r)
            for (unsigned p = 0; p < kProfPasses; ++p) {
                dev->CreateQuery(qd, &profQueries[r][p]);
                allOk &= (profQueries[r][p] != nullptr);
            }
        gpuProfReady = allOk;
    }
    render::logMsg(render::LogLevel::Info, "core_shaders_ms=",
                      std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - shaderStart).count(),
                      " keep_heavy_arena_cached=", keepHeavyArenaCached,
                      " shader_cache_hits=", shaderCache ? shaderCache->shaderHits() : 0u,
                      " shader_cache_misses=", shaderCache ? shaderCache->shaderMisses() : 0u);
}

Scene::Impl::ArenaCacheEntry *Scene::Impl::loadOrGetArena(const fs::path &arenaPath, const ProgressFn &onProgress) {
    const std::string id = arenaPath.parent_path().filename().u8string();
    if (auto it = arenaCache.find(id); it != arenaCache.end()) {
        return it->second.get();
    }
    auto entry = std::make_unique<ArenaCacheEntry>();
    entry->arenaId = id;
    entry->path = arenaPath;
    LoadProgressCallback assetProgress;
    if (onProgress) {
        assetProgress = [this, &onProgress](const std::string &, const std::string &label, int rawPct) {
            const int clampedRaw = std::clamp(rawPct, 0, 100);
            const int mapped = 58 + (16 * clampedRaw) / 100;
            startupLastPercent = std::max(startupLastPercent, std::clamp(mapped, 0, 99));
            Scene::ProgressInfo info;
            info.stage = "arenas";
            info.label = label;
            info.percent = startupLastPercent;
            info.coldCompile = isColdShaderCompile();
            onProgress(info);
        };
    }
    entry->asset = std::make_shared<ArenaAsset>(dev, ctx, arenaPath, shared, assetProgress);
    createMaterialConstantBuffers(entry->asset->materials, entry->bindings);
    bindCoreMaterialsFor(entry->asset->materials, entry->asset->textures, entry->bindings);
    auto *ptr = entry.get();
    arenaCache.emplace(id, std::move(entry));
    return ptr;
}

void Scene::Impl::ensureEntryAcceleration(ArenaCacheEntry &entry, const ProgressFn &onProgress) {
    if (entry.acceleration) return;
    const auto bvhStart = std::chrono::steady_clock::now();
    auto emitAccel = [&](int pct) {
        startupLastPercent = std::max(startupLastPercent, std::clamp(pct, 0, 99));
        Scene::ProgressInfo info;
        info.stage = "accel";
        info.label = "splash.CompilingShadersAndLighting";
        info.percent = startupLastPercent;
        info.coldCompile = isColdShaderCompile();
        if (onProgress) onProgress(info);
        else if (startupProgress) startupProgress(info);
    };
    emitAccel(76);
    sharedAccel.ensureBuilt(dev, ctx, shared);
    entry.acceleration = std::make_shared<Acceleration>(dev, ctx, *entry.asset, sharedAccel);
    entry.asset->rayMeshes = {};
    emitAccel(82);
    render::logMsg(render::LogLevel::Info, "bvh_build_ms arena=", entry.arenaId, " ms=",
                      std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - bvhStart).count());
}

double Scene::Impl::switchArena(const fs::path &arenaPath) {
    const auto t0 = std::chrono::steady_clock::now();
    const std::string nextId = arenaPath.parent_path().filename().u8string();
    if (active && active->arenaId == nextId) return 0.0;

    const std::string prevId = active ? active->arenaId : "";
    const bool alreadyCached = arenaCache.find(nextId) != arenaCache.end();
    auto *nextEntry = loadOrGetArena(arenaPath);
    if (rt >= 2) initializeRays([&] { ensureEntryAcceleration(*nextEntry); });

    active = nextEntry;
    accel = active->acceleration.get();
    if (accel) accel->forceRebuild();

    fixedShadow.Release();
    shadowReady = false;
    lightCellsDirty = true;
    hasLastLightState = false;
    clockOriginSec = -1.0;
    rasterDeferred.resources.Release();
    deferred[0].resources.Release();
    deferred[1].resources.Release();
    compactLights.resources.Release();
    trace.resources.Release();
    venueBindings.forwardMaterials.clear();
    venueBindings.tracedMaterials[0].clear();
    venueBindings.tracedMaterials[1].clear();
    robotBindings.forwardMaterials.clear();
    robotBindings.tracedMaterials[0].clear();
    robotBindings.tracedMaterials[1].clear();

    if (rt >= 2 && raw.visibility) {
        initializeRays([&] {
            bindRayComputeResources();
            bindTraceInputs();
        });
    }
    sequence = 0;
    history = false;
    hasPriorBones = false;
    robots.clear();

    if (!keepHeavyArenaCached && isHeavyArenaId(prevId) && !isHeavyArenaId(nextId)) {
        ctx->SetRenderTargets(0, nullptr, nullptr, kTransition);
        ctx->WaitForIdle();
        arenaCache.erase(prevId);
        dev->ReleaseStaleResources();
        render::logMsg(render::LogLevel::Info, "Low-VRAM eviction: released cached ", prevId, " arena layer");
    }

    const double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
    render::logMsg(render::LogLevel::Info, "switch_arena=", nextId, " cached=", alreadyCached,
                      " ms=", ms, " tris=", active->asset->totalTriangles,
                      " bvh_tris=", active->asset->totalRayTriangles);
    return ms;
}

Scene::Scene(IRenderDevice *d, IDeviceContext *c, TEXTURE_FORMAT colorFormat, const fs::path &path,
             Quality quality, const fs::path &robotRoot, const ProgressFn &onProgress, uint64_t dedicatedVramBytes,
             const fs::path &cacheDir) try
    : impl(std::make_unique<Impl>(d, c, colorFormat, path, quality, robotRoot, onProgress, dedicatedVramBytes, cacheDir)) {}
catch (...) {
    // A failed arena load can leave resource uploads queued on the immediate context.
    if (c) c->Flush();
    throw;
}

Scene::~Scene() = default;

double Scene::switchArena(const fs::path &arenaPath) {
    releaseCamera();
    return impl->switchArena(arenaPath);
}

QualityLimits Scene::limits(IRenderDevice *device, TEXTURE_FORMAT format) {
    const unsigned depth = device->GetTextureFormatInfoExt(TEX_FORMAT_D32_FLOAT).SampleCounts;
    unsigned hdrSamples = depth & device->GetTextureFormatInfoExt(TEX_FORMAT_RGBA16_FLOAT).SampleCounts;
    if (device->GetAdapterInfo().Type == ADAPTER_TYPE_INTEGRATED) {
        const auto &packed = device->GetTextureFormatInfoExt(TEX_FORMAT_R11G11B10_FLOAT);
        constexpr auto needed = BIND_RENDER_TARGET | BIND_SHADER_RESOURCE;
        if ((packed.SampleCounts & 6u) == 6u && (packed.BindFlags & needed) == needed)
            hdrSamples &= packed.SampleCounts;
    }
    return {(depth & device->GetTextureFormatInfoExt(format).SampleCounts) & 15u,
            hdrSamples & 15u,
            std::max<unsigned>(1, device->GetAdapterInfo().Sampler.MaxAnisotropy)};
}

void Scene::quality(Quality quality) {
    if (quality != impl->quality) {
        impl->changeQuality(quality);
        resetHistory();
    }
}

void Scene::setFullResRt(bool enabled) {
    if (impl->fullResRt != enabled) {
        impl->fullResRt = enabled;
        if (impl->outWidth && impl->outHeight) impl->resize(impl->outWidth, impl->outHeight);
        resetHistory();
    }
}

void Scene::setRobots(std::vector<RobotRenderState> robots) {
    impl->robots = std::move(robots);
    ++impl->robotGen;
}

void Scene::setSensorOwner(std::string owner) {
    impl->activeSensorOwner = std::move(owner);
}

void Scene::setRenderClock(double seconds) {
    if (!std::isfinite(seconds)) seconds = 0.0;
    if (impl->clockOriginSec < 0.0 ||
        (impl->restingCount == 0 && std::abs(seconds - impl->clockOriginSec) > 3600.0)) {
        // Align origin to a multiple of 11 s so fmod/phase animations remain continuous.
        impl->clockOriginSec = std::floor(seconds / 11.0) * 11.0;
    }
    impl->renderClockSec = seconds;
}

void Scene::resetResting() {
    impl->restingCount = 0;
    impl->restingDirtyMin = MaxRestingSlots;
    impl->restingDirtyMax = 0;
    impl->clockOriginSec = -1.0;
}

void Scene::setProjectiles(std::vector<ProjectileRenderState> projectiles) {
    impl->projectiles = std::move(projectiles);
}

void Scene::warmup(unsigned width, unsigned height, bool trace) {
    if (impl->outWidth != width || impl->outHeight != height) impl->resize(width, height);
    if (trace && impl->rt >= 2 && !impl->rayFailed) {
        impl->initializeRays([&] {
            if (!impl->trace.pipeline) {
                for (const auto *entry : Impl::rayShaders) impl->shader(SHADER_TYPE_COMPUTE, entry);
            }
            impl->ensureEntryAcceleration(*impl->active);
            impl->accel = impl->active->acceleration.get();
            if (!impl->gbuf[0]) impl->allocateGeometry(impl->width, impl->height);
            if (!impl->raw.visibility) impl->rayTargets();
        });
    }
}

void Scene::onRayFailure(std::function<void(const std::string &)> callback) {
    impl->rayFailure = std::move(callback);
}

void Scene::Impl::disableRays(const std::string &reason) {
    rayFailed = true;
    rt = 0;
    history = false;
    sequence = 0;
    ctx->Flush();
    trace = {};
    compactLights = {};
    filters = {};
    raw = {};
    for (unsigned i = 0; i < 2; ++i) {
        deferred[i].resources.Release();
        filtered[i] = {};
        guide[i].Release();
        venueBindings.tracedMaterials[i].clear();
        robotBindings.tracedMaterials[i].clear();
    }
    accel = nullptr;
    for (auto &[_, entry] : arenaCache) {
        for (auto &materials : entry->bindings.tracedMaterials) materials.clear();
        entry->activeEmitters.Release();
        entry->activeLightCells.Release();
        entry->acceleration.reset();
    }
    sharedAccel = {};
    render::logMsg(render::LogLevel::Warn, "hardware_rt_failed fallback=off reason=", reason);
    if (rayFailure) rayFailure(reason);
}

void Scene::rays(int mode, const ProgressFn &onProgress) {
    if (mode == impl->rt || (mode >= 2 && impl->rayFailed)) return;
    if (mode >= 2) {
        impl->initializeRays([&] {
            // Let DXC work on the compute shaders while the GPU builds the BLAS/TLAS.
            if (!impl->trace.pipeline) {
                for (const auto *entry : Impl::rayShaders) impl->shader(SHADER_TYPE_COMPUTE, entry);
            }
            impl->ensureEntryAcceleration(*impl->active, onProgress);
            impl->accel = impl->active->acceleration.get();
            if (impl->outWidth && impl->width) {
                const auto [nextRtW, nextRtH] = impl->desiredRtSize(impl->width, impl->height, mode);
                if (!impl->raw.visibility || nextRtW != impl->rtWidth || nextRtH != impl->rtHeight ||
                    impl->raw.visibility->GetDesc().Width != nextRtW ||
                    impl->raw.visibility->GetDesc().Height != nextRtH) {
                    impl->rtWidth = nextRtW;
                    impl->rtHeight = nextRtH;
                    impl->rayTargets();
                } else {
                    impl->bindRayComputeResources();
                    impl->bindTraceInputs();
                }
            }
        });
        if (impl->rayFailed) return;
    }
    impl->rt = mode;
    resetHistory();
}

void Scene::resetHistory() {
    releaseCamera();
    impl->sequence = 0;
    impl->history = false;
}

void Scene::draw(ITextureView *target, ITextureView *depth, unsigned w, unsigned h, const Camera &cam,
                 int view, const CameraProfile &p, const PropState &props, const IndustrialView *sensor, bool secondary) {
    impl->flushRestingBuffer();
    if (!secondary) return impl->draw(target, depth, w, h, cam, view, p, props, sensor);
    if (!cameraView || cameraView->rt != impl->rt) cameraView = std::make_unique<Impl>(*impl);
    cameraView->restingCount = impl->restingCount;
    cameraView->renderClockSec = impl->renderClockSec;
    cameraView->clockOriginSec = impl->clockOriginSec;
    cameraView->activeSensorOwner = impl->activeSensorOwner;
    cameraView->draw(target, depth, w, h, cam, view, p, props, sensor, &impl->robots, &impl->projectiles);
    if (!impl->trace.pipeline && cameraView->trace.pipeline) {
        impl->trace.pipeline = cameraView->trace.pipeline;
        impl->compactLights.pipeline = cameraView->compactLights.pipeline;
        impl->filters[0].pipeline = cameraView->filters[0].pipeline;
        impl->filters[1].pipeline = cameraView->filters[1].pipeline;
    }
    if (cameraView->rayFailed && !impl->rayFailed) impl->disableRays("Camera ray pipeline failed");
}

void Scene::releaseCamera() { cameraView.reset(); }

void Scene::display(ITextureView *source, ITextureView *target) {
    impl->ensureDisplayPass();
    if (!impl->displayPass.resources || impl->displayBoundSource != source) {
        impl->bind(impl->displayPass);
        setResource(impl->displayPass.resources, "DisplayImage", source);
        impl->displayBoundSource = source;
    }
    impl->fullscreen(impl->displayPass, target);
}

bool Scene::hasOfficialProps() const { return impl->active && impl->active->asset->assembled; }
bool Scene::hasVenue() const { return impl->active && impl->active->asset->hasVenue; }
const std::string &Scene::arenaId() const {
    static const std::string kEmpty;
    return impl->active ? impl->active->asset->arenaId : kEmpty;
}
size_t Scene::triangleCount() const { return impl->active ? impl->active->asset->totalTriangles : 0; }
size_t Scene::rayTriangleCount() const { return impl->active ? impl->active->asset->totalRayTriangles : 0; }
void Scene::setStartupProgressCallback(ProgressFn onProgress) {
    if (impl) {
        impl->startupProgress = std::move(onProgress);
    }
}
bool Scene::isColdShaderCompile() const {
    return !impl || impl->isColdShaderCompile();
}
void Scene::flushShaderCache() {
    if (impl && impl->shaderCache) impl->shaderCache->commitRenderedFrame();
}
