#include "scene_internal.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <stdexcept>

using namespace Diligent;
using namespace render::scene_detail;

bool Scene::Impl::outside(const Primitive &part, const InstanceMatrix &matrix) const {
    for (const auto &plane : planes) {
        float distance = plane[3], radius = 0;
        for (unsigned axis = 0; axis < 3; ++axis) {
            float projected = 0;
            for (unsigned row = 0; row < 3; ++row) projected += plane[row] * matrix.data[row][axis];
            distance += projected * part.center[axis] + plane[axis] * matrix.data[axis][3];
            radius += std::abs(projected) * part.extent[axis];
        }
        if (distance < -radius) return true;
    }
    return false;
}

void Scene::Impl::drawParts(const std::vector<Primitive> &parts, const std::vector<Material> &srcMats, Pass &pass,
                            const std::vector<RefCntAutoPtr<IShaderResourceBinding>> *bindings,
                            bool skipCutout) {
    if (parts.empty()) return;
    ctx->SetPipelineState(pass.pipeline);
    if (!bindings) ctx->CommitShaderResources(pass.resources, kTransition);
    unsigned lastMat = ~0u;
    for (const auto &pr : parts) {
        if (pr.venueLayers & hiddenVenueLayers) continue;
        if (skipCutout && srcMats[pr.material].alphaCutout) continue;
        const unsigned group = unsigned(srcMats[pr.material].animation[0]);
        if (&pass != &shadowPass && outside(pr, priorPropTransforms[group])) continue;
        if (bindings && pr.material != lastMat) {
            ctx->CommitShaderResources((*bindings)[pr.material], kTransition);
            lastMat = pr.material;
        }
        DrawIndexedAttribs draw{pr.count, VT_UINT32, kDrawFlags};
        draw.FirstIndexLocation = pr.first;
        draw.FirstInstanceLocation = 0;
        ctx->DrawIndexed(draw);
    }
}

void Scene::Impl::draw(ITextureView *target, ITextureView *depth, unsigned w, unsigned h, const Camera &cam, int view,
                       const CameraProfile &optics, const PropState &props, const IndustrialView *sensor,
                       const std::vector<RobotRenderState> *robotsOverride,
                       const std::vector<ProjectileRenderState> *projectilesOverride) {
    const auto &robotList = robotsOverride ? *robotsOverride : robots;
    const auto &projectileList = projectilesOverride ? *projectilesOverride : projectiles;
    auto &arena = activeArena();
    if (w != outWidth || h != outHeight) resize(w, h);
    const bool doProf = !sensor && gpuProfReady && render::logger().level() <= render::LogLevel::Debug;
    const unsigned pSlot = profRingIdx;
    if (doProf && profRecorded[pSlot]) {
        bool allReady = true;
        std::array<double, kProfPasses> vals{};
        for (unsigned p = 0; p < kProfPasses; ++p) {
            if (!profUsed[pSlot][p]) continue;
            QueryDataDuration d{};
            if (!profQueries[pSlot][p]->GetData(&d, sizeof(d), false)) { allReady = false; break; }
            if (d.Frequency > 0) vals[p] = double(d.Duration) * 1000.0 / double(d.Frequency);
        }
        if (allReady) {
            for (unsigned p = 0; p < kProfPasses; ++p) profAccumMs[p] += vals[p];
            ++profSamples;
            profRecorded[pSlot] = false;
            if (++profLogCounter >= 20 && profSamples > 0) {
                const double inv = 1.0 / double(profSamples);
                double tot = 0.0;
                for (double v : profAccumMs) tot += v * inv;
                render::logMsg(render::LogLevel::Debug,
                                  "gpu_pass_ms total=", tot,
                                  " gbuf=", profAccumMs[0] * inv,
                                  " trace=", profAccumMs[1] * inv,
                                  " filter=", profAccumMs[2] * inv,
                                  " prepass=", profAccumMs[3] * inv,
                                  " shade=", profAccumMs[4] * inv,
                                  " transp=", profAccumMs[5] * inv,
                                  " post=", profAccumMs[6] * inv);
                profAccumMs.fill(0.0);
                profSamples = 0;
                profLogCounter = 0;
            }
        }
    }
    const bool recordProf = doProf && !profRecorded[pSlot];
    if (recordProf) profUsed[pSlot].fill(false);
    auto profBegin = [&](unsigned p) {
        if (recordProf) {
            ctx->BeginQuery(profQueries[pSlot][p]);
            profUsed[pSlot][p] = true;
        }
    };
    auto profEnd = [&](unsigned p) {
        if (recordProf && profUsed[pSlot][p]) ctx->EndQuery(profQueries[pSlot][p]);
    };
    const bool hasVenue = shared.venue.loaded();
    Frame f{};
    const auto *pose = sensor ? sensor : cam.pose;
    if (pose) {
        const auto vector = [](const auto &v) -> Vec { return {v[0], v[1], v[2], 0.f}; };
        f.now = {vector(pose->eye), vector(pose->right), vector(pose->up), vector(pose->forward)};
    } else {
        f.now = cameraPose(cam);
    }
    const auto mask = render::hiddenVenueLayers(f.now.eye[0], f.now.eye[1], f.now.eye[2], f.now.forward[0],
                                                pose ? pose->cameraMode : 0, arena.arenaCenterX, arena.arenaCenterZ);
    if (mask != hiddenVenueLayers && hasVenue) {
        hiddenVenueLayers = mask;
        history = false;
        sequence = 0;
    }
    f.previous = history ? prior : f.now;
    const bool calibrated = sensor || optics.preset == 2;
    f.clipPlanes = {cam.nearM, cam.farM, cam.nearM / (cam.farM - cam.nearM), 0.f};
    f.frameMeta = {calibrated ? 1.f : 0.f, float(quality.samples), float(outWidth), float(outHeight)};
    f.lens = {cam.focal * float(height) / float(width), cam.focal, 1.f / float(width), 1.f / float(height)};
    for (unsigned index = 0; index < planes.size(); ++index) {
        auto &plane = planes[index];
        plane[3] = index == 4 ? -cam.nearM : index == 5 ? cam.farM : 0.f;
        for (unsigned axis = 0; axis < 3; ++axis) {
            plane[axis] = f.now.forward[axis] * (index == 5 ? -1.f : 1.f);
            if (index < 4)
                plane[axis] += (index % 2 ? -1.f : 1.f) * f.lens[index / 2] *
                               (index < 2 ? f.now.right[axis] : f.now.up[axis]);
            plane[3] -= plane[axis] * f.now.eye[axis];
        }
    }
    f.settings = {quality.pbr ? (quality.ao ? 3.f : 2.f) : 1.f, float(view), float(quality.shadow ? shadowSize : 1),
                  float(std::memcmp(&f.now, &f.previous, sizeof(Pose)) != 0)};
    const auto &image = optics.imaging;
    const auto &raysCfg = optics.rays;
    const auto [shutterMs, gain] = optics.exposure();
    f.optics = {shutterMs * gain / 3000.f,
                image.bloom && !calibrated ? image.strength : 0.f, image.gamma, float(hasVenue)};
    f.rayCount = {float(raysCfg.shadow), float(raysCfg.ao), float(raysCfg.reflections), raysCfg.cutoff};
    f.rayMix = {float(raysCfg.denoise), raysCfg.gi ? raysCfg.bounce : 0.f, raysCfg.spill, raysCfg.history};
    f.colorGrade = {image.temperature, image.contrast, image.saturation, image.tint};
    f.cameraFx = {image.threshold, (!calibrated && image.white) ? image.core : 0.f, float(image.automatic), float(quality.shadow)};
    const unsigned slot = sequence % 2;
    const float propTime = static_cast<float>(std::fmod(std::max(0.0, props.time), 15.0));
    const float relClock = static_cast<float>(clockOriginSec >= 0.0 ? (renderClockSec - clockOriginSec) : renderClockSec);
    f.temporal = {float(sequence), float(rt), float(sequence > 0), propTime};
    f.renderClockSec = {relClock, float(optics.preset), 0.f, 0.f};
    f.shutterParams = {shutterMs * .001f, 0.f, 0.f, 0.f};
    const bool isInfiniteLab = (arena.arenaId == "lab_flat");
    f.arenaBounds = {arena.arenaHalfW, arena.arenaHalfD, isInfiniteLab ? -1.f : (arena.assembled ? 1.f : 0.f), arena.floorBaseY};
    f.arenaCenter = {arena.arenaCenterX, arena.arenaCenterZ, 0.f, 0.f};
    const auto transforms = computePropTransforms(props, arena);
    const auto priorTransforms = history ? priorPropTransforms : transforms;
    packPropTransforms(transforms, f.propTransforms);
    packPropTransforms(priorTransforms, f.previousPropTransforms);
    for (unsigned team = 0; team < 2; ++team) {
        const auto &energy = props.energy[team];
        const auto &base = props.base[team];
        const auto &outpost = props.outpost[team];
        const auto &core = props.core[team];
        const auto &station = props.station[team];
        f.energyState[team] = {float(energy.stage), float(energy.mask), float(energy.completed), float(energy.progress)};
        // Same smooth open thresholds as the Web dart-station chamber light.
        const float door = std::clamp((float(station.door) - .04f) / .41f, 0.f, 1.f);
        f.deviceLights[team] = {1.f, 1.f, float(station.status), door * door * (3.f - 2.f * door)};
        unsigned packed = 0;
        for (unsigned index = 0; index < 5; ++index) packed |= unsigned(energy.blades[index]) << (3 * index);
        f.bladeState[team] = {float(packed), float(energy.custom ? energy.center : (props.authoritativeRune ? energy.large : props.energyBig)), float(energy.custom), float(outpost.hp > 0)};
        f.towerState[team] = {float(base.hp) / 10000.f, float(outpost.hp) / 1000.f, float(base.opening), 1.f};
        f.coreState[team] = {float(core.stage), float(Core::tick(core.target)), float(Core::tick(core.value[Core::Roll])), float(core.level)};
        for (unsigned i = 0; i < 3; ++i)
            f.overrides[team][i] = float(core.mode[i] + 8 * (core.color[i] == 1 ? team + 1 : core.color[i] == 2 ? 2 - team : core.color[i]));
        f.overrides[team][3] = base.expert ? 1.f : 0.f;
    }
    f.propClock = {float(props.energyTime), float(props.outpost[0].color), float(props.outpost[1].color), props.energyBig ? 1.f : 0.f};

    if (calibrated && !quality.pbr) f.settings[0] = 0.f;
    const bool robotsMoved = prepareRobotsForFrame(f, sensor, robotList);
    f.dynamicLightMeta[1] = float(calibrated ? 0x03u : 0x05u);
    const bool reflectCourt = !calibrated && !parent && optics.planarReflections && quality.pbr && view == 1 &&
                              arena.courtPlanes[0][1] > 0.f && arena.courtPlanes[1][1] > 0.f;
    f.renderClockSec[2] = reflectCourt ? 1.f : 0.f;

    void *dst = nullptr;
    ctx->MapBuffer(frame, MAP_WRITE, MAP_FLAG_DISCARD, dst);
    if (!dst) throw std::runtime_error("Frame upload failed");
    std::memcpy(dst, &f, sizeof f);
    ctx->UnmapBuffer(frame, MAP_WRITE);

    const bool hadHistory = history;
    IBuffer *boundVb = nullptr;
    IBuffer *boundIb = nullptr;
    auto bindMesh = [&](IBuffer *vb, IBuffer *ib) {
        if (boundVb == vb && boundIb == ib) return;
        IBuffer *vbs[2] = {vb, instanceSlotBuffer};
        Uint64 offsets[2] = {0, 0};
        ctx->SetVertexBuffers(0, 2, vbs, offsets, kTransition);
        ctx->SetIndexBuffer(ib, 0, kTransition);
        boundVb = vb;
        boundIb = ib;
    };
    auto drawOpaqueWorld = [&](Pass &pass,
                               const std::vector<RefCntAutoPtr<IShaderResourceBinding>> &arenaBinds,
                               const std::vector<RefCntAutoPtr<IShaderResourceBinding>> &venueBinds,
                               const std::vector<RefCntAutoPtr<IShaderResourceBinding>> &robotBinds,
                               bool skipCutout = false) {
        bindMesh(arena.vertices, arena.indices);
        drawParts(arena.draws, arena.materials, pass, &arenaBinds, skipCutout);
        if (hasVenue) {
            bindMesh(shared.venue.vertices, shared.venue.indices);
            drawParts(shared.venue.draws, shared.venue.materials, pass, &venueBinds);
        }
        if (!frameRobotOpaqueDraws.empty() && shared.robot.robot.loaded) {
            bindMesh(shared.robot.vertices, shared.robot.indices);
            drawRobotParts(frameRobotOpaqueDraws, pass, &robotBinds, &pass != &shadowPass);
        }
    };

    priorPropTransforms = transforms;
    prior = f.now;
    history = true;

    bool labShadowMoved = false;
    if (isInfiniteLab) {
        const float cx = std::floor(f.now.eye[0] * 0.5f) * 2.f;
        const float cz = std::floor(f.now.eye[2] * 0.5f) * 2.f;
        if (cx != lastLabShadowCenter[0] || cz != lastLabShadowCenter[1]) {
            lastLabShadowCenter = {cx, cz};
            labShadowMoved = true;
        }
    }
    const bool shareParentShadow = parent && !isInfiniteLab;
    Impl *shadowOwner = shareParentShadow ? parent : this;
    const uint64_t curRobotGen = shadowOwner->robotGen;
    if (quality.shadow && rt < 2) {
        bool needShadow = !shadowOwner->shadowReady;
        if (!needShadow) {
            if (isInfiniteLab && labShadowMoved) {
                needShadow = true;
            } else if (std::memcmp(transforms.data(), shadowOwner->lastShadowTransforms.data(), sizeof(transforms)) != 0) {
                needShadow = true;
            } else if (curRobotGen != shadowOwner->shadowRobotGen) {
                if (robotsMoved) needShadow = true;
                else shadowOwner->shadowRobotGen = curRobotGen;
            }
        }
        if (needShadow) {
            ensureShadowPass();
            ITexture *shadowTex = activeShadowTexture();
            setViewport(shadowSize, shadowSize);
            if (arena.shadowDraws.empty()) {
                auto *dsv = shadowTex->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
                ctx->SetRenderTargets(0, nullptr, dsv, kTransition);
                ctx->ClearDepthStencil(dsv, CLEAR_DEPTH_FLAG, 1.f, 0, kTransition);
            } else {
                if (!shadowOwner->fixedShadow) {
                    shadowOwner->fixedShadow = texture("Fixed caster depth", shadowSize, shadowSize, TEX_FORMAT_D32_FLOAT,
                                                       BIND_DEPTH_STENCIL | BIND_SHADER_RESOURCE);
                    auto *fixed = shadowOwner->fixedShadow->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
                    ctx->SetRenderTargets(0, nullptr, fixed, kTransition);
                    ctx->ClearDepthStencil(fixed, CLEAR_DEPTH_FLAG, 1.f, 0, kTransition);
                    bindMesh(arena.vertices, arena.indices);
                    drawParts(arena.shadowDraws, arena.materials, shadowPass, &active->bindings.shadowMaterials);
                }
                ctx->SetRenderTargets(0, nullptr, nullptr, kTransition);
                ctx->CopyTexture(CopyTextureAttribs{shadowOwner->fixedShadow, kTransition, shadowTex, kTransition});
                ctx->SetRenderTargets(0, nullptr, shadowTex->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL), kTransition);
                setViewport(shadowSize, shadowSize);
            }
            if (!arena.movingDraws.empty()) {
                bindMesh(arena.vertices, arena.indices);
                drawParts(arena.movingDraws, arena.materials, shadowPass, &active->bindings.shadowMaterials);
            }
            if (!frameRobotOpaqueDraws.empty() && shared.robot.robot.loaded) {
                bindMesh(shared.robot.vertices, shared.robot.indices);
                drawRobotParts(frameRobotOpaqueDraws, shadowPass, &robotBindings.shadowMaterials, false);
            }
            shadowOwner->shadowReady = true;
            shadowOwner->shadowRobotGen = curRobotGen;
            shadowOwner->lastShadowTransforms = transforms;
        }
    }

    if (reflectCourt) {
        // The rough reflection of autonomous props needs only a 30 Hz refresh.
        // View, chassis, material and light state changes bypass this interval.
        const double clock = renderClockSec > 0.0 ? renderClockSec : props.time;
        const bool refresh = !hadHistory || robotsMoved || f.settings[3] != 0.f || mirrorLens != f.lens ||
                             mirrorLeds != f.robotLeds || mirrorLightCount != f.dynamicLightMeta[0] ||
                             clock < mirrorTime || clock - mirrorTime >= 1.0 / 30.0;
        if (refresh) {
            drawReflection(f);
            mirrorTime = clock;
            mirrorLens = f.lens;
            mirrorLeds = f.robotLeds;
            mirrorLightCount = f.dynamicLightMeta[0];
            boundVb = boundIb = nullptr;
        }
    } else {
        mirrorTime = -1.0;
    }
    const bool needUpscale = (width != outWidth || height != outHeight);
    ITextureView *sceneDepth = gbufDepth ? gbufDepth->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL) : depth;
    const bool forwardFinal = !quality.pbr && view == 1;
    const bool reuseGeometry = quality.samples == 1 && quality.pbr;
    const bool runRasterAo = quality.pbr && quality.ao && rt < 2 && view == 1;
    if (view != 1 || rt >= 2 || reuseGeometry) {
        if (!gbuf[0]) allocateGeometry(width, height);
        profBegin(0);
        ITextureView *rtv[5];
        for (int i = 0; i < 5; i++) rtv[i] = gbuf[i]->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET);
        ctx->SetRenderTargets(5, rtv, sceneDepth, kTransition);
        setViewport(width, height);
        float clear[4]{};
        for (auto *v : rtv) ctx->ClearRenderTarget(v, clear, kTransition);
        ctx->ClearDepthStencil(sceneDepth, CLEAR_DEPTH_FLAG, 0.f, 0, kTransition);
        if (view == 1 && rt >= 2 && !reuseGeometry) {
            ensureGeometryRt();
            drawOpaqueWorld(geometryRt, active->bindings.rtMaterials, venueBindings.rtMaterials, robotBindings.rtMaterials);
        } else {
            drawOpaqueWorld(geometry, active->bindings.materials, venueBindings.materials, robotBindings.materials);
        }
        profEnd(0);
    } else if (runRasterAo) {
        if (!gbuf[1] || !gbuf[2]) allocateDepthNormals(width, height);
        ensureDepthOnly();
        profBegin(0);
        ITextureView *rtv[2] = {
            gbuf[1]->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET),
            gbuf[2]->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET),
        };
        ctx->SetRenderTargets(2, rtv, sceneDepth, kTransition);
        setViewport(width, height);
        float clear[4]{};
        ctx->ClearRenderTarget(rtv[0], clear, kTransition);
        ctx->ClearRenderTarget(rtv[1], clear, kTransition);
        ctx->ClearDepthStencil(sceneDepth, CLEAR_DEPTH_FLAG, 0.f, 0, kTransition);
        drawOpaqueWorld(depthOnly, active->bindings.depthMaterials, venueBindings.depthMaterials, robotBindings.depthMaterials, true);
        profEnd(0);
    }
    if (runRasterAo) {
        ensureSsaoPasses();
        fullscreen(ssaoPass, ssaoRaw->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
        fullscreen(ssaoBlurH, ssaoBlurTmp->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
        fullscreen(ssaoBlurV, ssaoFiltered->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
    }
    if (view != 1 && !(view == 7 && rt >= 2)) {
        ensureDebugPass();
        fullscreen(debug, target);
        return;
    }
    ITextureView *color = !multisample
                              ? (needUpscale ? mapped->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET) : target)
                              : multisample->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET);
    ITextureView *activeDepth = reuseGeometry ? sceneDepth : multisampleDepth->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
    if (rt >= 2) {
        ctx->SetRenderTargets(0, nullptr, nullptr, kTransition);
        accel->refit(ctx, transforms, frameRobotBlas);
        if (!trace.resources || !filters[slot].resources || !compactLights.resources) bindRayComputeResources();
        profBegin(1);
        Impl *lightOwner = parent ? parent : this;
        const bool lightsChanged =
            lightOwner->lightCellsDirty || !lightOwner->hasLastLightState ||
            lightOwner->lastLightEnergy != f.energyState ||
            lightOwner->lastLightTower != f.towerState ||
            lightOwner->lastLightCore != f.coreState ||
            lightOwner->lastLightOverrides != f.overrides ||
            lightOwner->lastLightDevice != f.deviceLights ||
            lightOwner->lastLightBlade != f.bladeState ||
            lightOwner->lastLightPropClock != f.propClock ||
            lightOwner->lastLightTime != f.temporal[3] ||
            std::memcmp(lightOwner->lastLightTransforms.data(), transforms.data(), sizeof(transforms)) != 0;
        if (lightsChanged) {
            dispatchBound(compactLights, LightGridW, LightGridH);
            lightOwner->lightCellsDirty = false;
            lightOwner->hasLastLightState = true;
            lightOwner->lastLightEnergy = f.energyState;
            lightOwner->lastLightTower = f.towerState;
            lightOwner->lastLightCore = f.coreState;
            lightOwner->lastLightOverrides = f.overrides;
            lightOwner->lastLightDevice = f.deviceLights;
            lightOwner->lastLightBlade = f.bladeState;
            lightOwner->lastLightPropClock = f.propClock;
            lightOwner->lastLightTime = f.temporal[3];
            lightOwner->lastLightTransforms = transforms;
        }
        dispatchBound(trace, rtWidth, rtHeight);
        profEnd(1);
        profBegin(2);
        dispatchBound(filters[slot], rtWidth, rtHeight);
        profEnd(2);
    }
    if (!hasVenue) {
        ensureStudioFloor();
        fullscreen(studioFloor, color);
    }
    const bool useA2cCutouts = quality.samples > 1 && !arena.cutoutDraws.empty();
    if (forwardFinal || !reuseGeometry) {
        profBegin(3);
        ensureDepthPrePass(quality.samples);
        ctx->SetRenderTargets(0, nullptr, activeDepth, kTransition);
        setViewport(width, height);
        ctx->ClearDepthStencil(activeDepth, CLEAR_DEPTH_FLAG, 0.f, 0, kTransition);
        drawOpaqueWorld(depthPrePass, active->bindings.depthPreMaterials, venueBindings.depthPreMaterials, robotBindings.depthPreMaterials, true);
        if (!useA2cCutouts && !arena.cutoutDraws.empty()) {
            bindMesh(arena.vertices, arena.indices);
            drawParts(arena.cutoutDraws, arena.materials, depthPreCutout, &active->bindings.depthPreCutoutMaterials);
        }
        profEnd(3);
    }
    profBegin(4);
    if (forwardFinal) {
        ensureForwardPass(forward);
        ctx->SetRenderTargets(1, &color, activeDepth, kTransition);
        setViewport(width, height);
        const float dark[] = {.003f, .004f, .005f, 1.f};
        if (hasVenue) ctx->ClearRenderTarget(color, dark, kTransition);
        drawOpaqueWorld(forward, active->bindings.cadMaterials, venueBindings.cadMaterials, robotBindings.cadMaterials, useA2cCutouts);
        if (useA2cCutouts) {
            if (!forwardCutout.pipeline)
                forwardCutout = make("ForwardVS", "ForwardPS", &colorFormat, 1, true, true, false, quality.samples, false, true);
            bindMesh(arena.vertices, arena.indices);
            drawParts(arena.cutoutDraws, arena.materials, forwardCutout, &active->bindings.cadMaterials);
        }
    } else {
        ctx->SetRenderTargets(1, &color, activeDepth, kTransition);
        setViewport(width, height);
        const float clear[] = {.8f, .8f, .9f, 1.f};
        if (hasVenue) ctx->ClearRenderTarget(color, clear, kTransition);
        if (reuseGeometry) {
            if (rt >= 2) {
                if (!deferred[slot].resources) bindTraceInputs();
                fullscreen(deferred[slot], color);
            } else {
                ensureRasterDeferred();
                fullscreen(rasterDeferred, color);
            }
        } else {
            if (rt >= 2) {
                ensureTracedMaterials();
                drawOpaqueWorld(light, active->bindings.tracedMaterials[slot],
                                venueBindings.tracedMaterials[slot], robotBindings.tracedMaterials[slot], useA2cCutouts);
                if (useA2cCutouts) {
                    if (!lightCutout.pipeline) {
                        const auto fmt = activeSurfaceFormat();
                        lightCutout = make("GeometryVS", "StudioPS", &fmt, 1, true, true, false, quality.samples, false, true);
                    }
                    bindMesh(arena.vertices, arena.indices);
                    drawParts(arena.cutoutDraws, arena.materials, lightCutout, &active->bindings.tracedMaterials[slot]);
                }
            } else {
                ensureLightPass();
                drawOpaqueWorld(light, active->bindings.forwardMaterials,
                                venueBindings.forwardMaterials, robotBindings.forwardMaterials, useA2cCutouts);
                if (useA2cCutouts) {
                    if (!lightCutout.pipeline) {
                        const auto fmt = activeSurfaceFormat();
                        lightCutout = make("GeometryVS", "StudioPS", &fmt, 1, true, true, false, quality.samples, false, true);
                    }
                    bindMesh(arena.vertices, arena.indices);
                    drawParts(arena.cutoutDraws, arena.materials, lightCutout, &active->bindings.forwardMaterials);
                }
            }
        }
    }
    if (restingCount) drawProjectiles(color, activeDepth, true, projectileList);
    profEnd(4);
    const bool hasVenueTransp = !shared.venue.transparentDraws.empty();
    if (!arena.transparentDraws.empty() || hasVenueTransp || !frameRobotTransparentDraws.empty() || !projectileList.empty()) {
        profBegin(5);
        ctx->SetRenderTargets(1, &color, activeDepth, kTransition);
        setViewport(width, height);
        if (!arena.transparentDraws.empty()) {
            bindMesh(arena.vertices, arena.indices);
            drawParts(arena.transparentDraws, arena.materials, transparent, &active->bindings.materials);
        }
        if (hasVenueTransp) {
            bindMesh(shared.venue.vertices, shared.venue.indices);
            drawParts(shared.venue.transparentDraws, shared.venue.materials, transparent,
                      &venueBindings.materials);
        }
        if (!frameRobotTransparentDraws.empty() && shared.robot.robot.loaded) {
            bindMesh(shared.robot.vertices, shared.robot.indices);
            drawRobotParts(frameRobotTransparentDraws, transparent, &robotBindings.materials);
        }
        if (!projectileList.empty())
            drawProjectiles(color, activeDepth, false, projectileList);
        profEnd(5);
    }
    ctx->SetRenderTargets(0, nullptr, nullptr, kTransition);
    profBegin(6);
    if (quality.pbr && quality.samples > 1) {
        fullscreen(resolvePass, hdr->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
    } else if (!quality.pbr && quality.samples > 1) {
        ResolveTextureSubresourceAttribs resolve{};
        resolve.SrcTextureTransitionMode = resolve.DstTextureTransitionMode = kTransition;
        ITexture *dstTex = forwardFinal ? (needUpscale ? mapped.RawPtr() : target->GetTexture()) : hdr.RawPtr();
        ctx->ResolveTextureSubresource(multisample, dstTex, resolve);
    }
    if (!forwardFinal) {
        ensurePostPasses();
        fullscreen(meterPass, meter->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
        if (!calibrated && image.bloom && image.strength > 0.f && bloom) drawBloom();
        const bool runSmaa = !calibrated && quality.edge && view != 7;
        if (!needUpscale) {
            if (!runSmaa) {
                fullscreen(output, target);
            } else {
                fullscreen(output, mapped->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
                ensureSmaaPasses(mapped);
                fullscreen(smaaEdgePass, smaaEdges->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
                fullscreen(smaaWeightPass, smaaBlend->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
                fullscreen(smaaBlendPass, target);
            }
        } else {
            fullscreen(output, mapped->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
            ITexture *upSrc = mapped.RawPtr();
            if (runSmaa && smaaOut) {
                ensureSmaaPasses(mapped);
                fullscreen(smaaEdgePass, smaaEdges->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
                fullscreen(smaaWeightPass, smaaBlend->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
                fullscreen(smaaBlendPass, smaaOut->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
                upSrc = smaaOut.RawPtr();
            }
            upscaleTo(upSrc, target, calibrated);
        }
    } else if (needUpscale) {
        upscaleTo(mapped.RawPtr(), target, calibrated);
    }
    profEnd(6);
    if (recordProf) profRecorded[pSlot] = true;
    if (doProf) profRingIdx = (profRingIdx + 1) % kProfRing;
    ++sequence;
}
