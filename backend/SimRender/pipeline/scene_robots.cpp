#include "scene_internal.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <stdexcept>

using namespace Diligent;
using namespace simrender::scene_detail;

void Scene::Impl::initRobotBuffers() {
    BufferDesc bd{};
    bd.Name = "Robot bone transforms";
    bd.Size = MaxBoneSlots * sizeof(BoneSlotGpu);
    bd.ElementByteStride = sizeof(BoneSlotGpu);
    bd.Mode = BUFFER_MODE_STRUCTURED;
    bd.BindFlags = BIND_SHADER_RESOURCE;
    bd.Usage = USAGE_DYNAMIC;
    bd.CPUAccessFlags = CPU_ACCESS_WRITE;
    dev->CreateBuffer(bd, nullptr, &boneBuffer);
    if (!boneBuffer) throw std::runtime_error("Missing robot bone buffer");

    std::array<Uint32, MaxBoneSlots> slotIds{};
    for (Uint32 i = 0; i < MaxBoneSlots; ++i) slotIds[i] = i;
    BufferDesc idDesc{};
    idDesc.Name = "Instance slot indices";
    idDesc.Size = slotIds.size() * sizeof(Uint32);
    idDesc.BindFlags = BIND_VERTEX_BUFFER;
    idDesc.Usage = USAGE_IMMUTABLE;
    BufferData idInit{slotIds.data(), idDesc.Size};
    dev->CreateBuffer(idDesc, &idInit, &instanceSlotBuffer);
    if (!instanceSlotBuffer) throw std::runtime_error("Missing instance slot vertex buffer");
    for (auto &m : priorBoneTransforms) m = identityMatrix();

    BufferDesc barDesc{};
    barDesc.Name = "Robot overhead health bars";
    barDesc.Size = MaxDynamicRobots * sizeof(RobotBarGpu);
    barDesc.ElementByteStride = sizeof(RobotBarGpu);
    barDesc.Mode = BUFFER_MODE_STRUCTURED;
    barDesc.BindFlags = BIND_SHADER_RESOURCE;
    barDesc.Usage = USAGE_DYNAMIC;
    barDesc.CPUAccessFlags = CPU_ACCESS_WRITE;
    dev->CreateBuffer(barDesc, nullptr, &overheadBarBuffer);
    if (!overheadBarBuffer) throw std::runtime_error("Missing overhead health bar buffer");

    BufferDesc dbgDesc{};
    dbgDesc.Name = "Debug 3D indicator lines";
    dbgDesc.Size = MaxDebugLines * sizeof(DebugLineGpu);
    dbgDesc.ElementByteStride = sizeof(DebugLineGpu);
    dbgDesc.Mode = BUFFER_MODE_STRUCTURED;
    dbgDesc.BindFlags = BIND_SHADER_RESOURCE;
    dbgDesc.Usage = USAGE_DYNAMIC;
    dbgDesc.CPUAccessFlags = CPU_ACCESS_WRITE;
    dev->CreateBuffer(dbgDesc, nullptr, &debugLineBuffer);
    if (!debugLineBuffer) throw std::runtime_error("Missing debug indicator buffer");
}

void Scene::Impl::initProjectileBuffers() {
    constexpr Uint32 maxProjectileInstances = 1756;
    BufferDesc desc{};
    desc.Name = "Projectile render instances";
    desc.Size = maxProjectileInstances * sizeof(ProjectileGpu);
    desc.ElementByteStride = sizeof(ProjectileGpu);
    desc.Mode = BUFFER_MODE_STRUCTURED;
    desc.BindFlags = BIND_SHADER_RESOURCE;
    desc.Usage = USAGE_DYNAMIC;
    desc.CPUAccessFlags = CPU_ACCESS_WRITE;
    dev->CreateBuffer(desc, nullptr, &projectileBuffer);
    if (!projectileBuffer) throw std::runtime_error("Missing projectile instance buffer");

    desc.Name = "Resting projectile slots";
    desc.Size = MaxRestingSlots * sizeof(ProjectileGpu);
    desc.Usage = USAGE_DEFAULT;
    desc.CPUAccessFlags = CPU_ACCESS_NONE;
    dev->CreateBuffer(desc, nullptr, &restingBuffer);
    if (!restingBuffer) throw std::runtime_error("Missing resting projectile buffer");
}

void Scene::Impl::ensureOverheadBarPass() {
    if (!overheadBarPass.pipeline) {
        overheadBarPass = make("OverheadBarVS", "OverheadBarPS", &colorFormat, 1, false, false, true);
    }
    if (!overheadBarPass.resources) {
        if (!gbuf[2]) allocateGeometry(std::max(1u, width), std::max(1u, height));
        bind(overheadBarPass);
        setResource(overheadBarPass.resources, "OverheadBars",
                    overheadBarBuffer->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE), SHADER_TYPE_VERTEX);
        setResource(overheadBarPass.resources, "DepthZ", srvOf(gbuf[2]));
    }
}

void Scene::Impl::drawOverheadBars(ITextureView *target, unsigned outW, unsigned outH) {
    if (activeOverheadBarCount == 0 || !target || !overheadBarBuffer) return;
    ensureOverheadBarPass();
    Viewport vp{};
    vp.Width = static_cast<float>(outW);
    vp.Height = static_cast<float>(outH);
    vp.MaxDepth = 1.f;
    ctx->SetViewports(1, &vp, outW, outH);
    Rect sc{0, 0, static_cast<Int32>(outW), static_cast<Int32>(outH)};
    ctx->SetScissorRects(1, &sc, 0, 0);
    ctx->SetRenderTargets(1, &target, nullptr, kTransition);
    ctx->SetPipelineState(overheadBarPass.pipeline);
    ctx->CommitShaderResources(overheadBarPass.resources, kTransition);
    DrawAttribs da{6, DRAW_FLAG_VERIFY_ALL};
    da.NumInstances = activeOverheadBarCount;
    ctx->Draw(da);
}

void Scene::setDebugLines(std::vector<DebugIndicatorLine> lines) {
    if (lines.size() > MaxDebugLines) lines.resize(MaxDebugLines);
    impl->debugLines = std::move(lines);
    impl->activeDebugLineCount = static_cast<unsigned>(impl->debugLines.size());
    impl->debugLinesDirty = true;
}

void Scene::Impl::ensureDebugLinePass() {
    if (!debugLinePass.pipeline) {
        debugLinePass = make("DebugLineVS", "DebugLinePS", &colorFormat, 1, false, false, true);
    }
    if (!debugLinePass.resources) {
        if (!gbuf[2]) allocateGeometry(std::max(1u, width), std::max(1u, height));
        bind(debugLinePass);
        setResource(debugLinePass.resources, "DebugLines",
                    debugLineBuffer->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE), SHADER_TYPE_VERTEX);
        setResource(debugLinePass.resources, "DepthZ", srvOf(gbuf[2]));
    }
}

void Scene::Impl::drawDebugLines(ITextureView *target, unsigned outW, unsigned outH) {
    if (activeDebugLineCount == 0 || !target || !debugLineBuffer) return;
    if (debugLinesDirty) {
        void *mapped = nullptr;
        ctx->MapBuffer(debugLineBuffer, MAP_WRITE, MAP_FLAG_DISCARD, mapped);
        if (mapped) {
            auto *dst = static_cast<DebugLineGpu *>(mapped);
            for (unsigned i = 0; i < activeDebugLineCount; ++i) {
                const auto &l = debugLines[i];
                dst[i].p0AndWidth = {l.p0[0], l.p0[1], l.p0[2], l.widthPx};
                dst[i].p1AndStyle = {l.p1[0], l.p1[1], l.p1[2], l.style};
                dst[i].color = l.color;
            }
            ctx->UnmapBuffer(debugLineBuffer, MAP_WRITE);
        }
        debugLinesDirty = false;
    }
    ensureDebugLinePass();
    Viewport vp{};
    vp.Width = static_cast<float>(outW);
    vp.Height = static_cast<float>(outH);
    vp.MaxDepth = 1.f;
    ctx->SetViewports(1, &vp, outW, outH);
    Rect sc{0, 0, static_cast<Int32>(outW), static_cast<Int32>(outH)};
    ctx->SetScissorRects(1, &sc, 0, 0);
    ctx->SetRenderTargets(1, &target, nullptr, kTransition);
    ctx->SetPipelineState(debugLinePass.pipeline);
    ctx->CommitShaderResources(debugLinePass.resources, kTransition);
    DrawAttribs da{6, DRAW_FLAG_VERIFY_ALL};
    da.NumInstances = activeDebugLineCount;
    ctx->Draw(da);
}

static ProjectileGpu projectileInstance(const ProjectileRenderState &source) {
    ProjectileGpu gpu{};
    gpu.positionAndRadius = {source.position[0], source.position[1], source.position[2], source.radius};
    gpu.velocityAndImpactAge = {source.velocity[0], source.velocity[1], source.velocity[2], source.impactAge};
    gpu.colorAndIntensity = Vec{48.f, 310.f, 178.f, 1.f};
    gpu.state = {source.sleeping ? 1.f : 0.f, source.spawnClockSec, source.ageSeconds, 0.f};
    return gpu;
}

void Scene::setRestingSlot(unsigned slot, const ProjectileRenderState &shot) {
    if (slot >= MaxRestingSlots || slot > impl->restingCount) return;
    const auto gpu = projectileInstance(shot);
    impl->ctx->UpdateBuffer(impl->restingBuffer, slot * sizeof(gpu), sizeof(gpu), &gpu, kTransition);
    impl->restingCount = std::max(impl->restingCount, slot + 1);
}

void Scene::Impl::ensureProjectilePass(Pass &pass, bool resting) {
    if (!pass.pipeline) {
        const auto format = activeSurfaceFormat();
        const bool useBlend = !resting || quality.samples == 1;
        const bool useA2c = resting && quality.samples > 1;
        pass = make("ProjectileVS", resting ? "RestingPS" : "ProjectilePS", &format, 1, true, false, useBlend, quality.samples, false, useA2c);
    }
    if (!pass.resources) {
        bind(pass);
        auto &buffer = resting ? restingBuffer : projectileBuffer;
        setResource(pass.resources, "Projectiles", buffer->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE), SHADER_TYPE_VERTEX);
    }
}

void Scene::Impl::drawProjectiles(ITextureView *target, ITextureView *depth, bool resting) {
    const auto count = resting ? restingCount : static_cast<unsigned>(std::min<size_t>(projectiles.size(), 1756));
    if (!count || !target) return;
    if (!resting) {
        void *mappedData = nullptr;
        ctx->MapBuffer(projectileBuffer, MAP_WRITE, MAP_FLAG_DISCARD, mappedData);
        if (!mappedData) throw std::runtime_error("Projectile buffer upload failed");
        auto *instances = static_cast<ProjectileGpu *>(mappedData);
        for (unsigned i = 0; i < count; ++i)
            instances[i] = projectileInstance(projectiles[i]);
        ctx->UnmapBuffer(projectileBuffer, MAP_WRITE);
    }
    auto &pass = resting ? restingPass : projectilePass;
    ensureProjectilePass(pass, resting);
    Viewport viewport{};
    viewport.Width = static_cast<float>(width);
    viewport.Height = static_cast<float>(height);
    viewport.MaxDepth = 1.f;
    ctx->SetViewports(1, &viewport, width, height);
    Rect scissor{0, 0, static_cast<Int32>(width), static_cast<Int32>(height)};
    ctx->SetScissorRects(1, &scissor, 0, 0);
    ctx->SetRenderTargets(1, &target, depth, kTransition);
    ctx->SetPipelineState(pass.pipeline);
    ctx->CommitShaderResources(pass.resources, kTransition);
    DrawAttribs draw{6, DRAW_FLAG_VERIFY_ALL};
    draw.NumInstances = count;
    ctx->Draw(draw);
}

void Scene::Impl::drawRobotParts(const std::vector<RobotDrawItem> &items, Pass &pass,
                                 const std::vector<RefCntAutoPtr<IShaderResourceBinding>> *bindings) {
    if (items.empty()) return;
    ctx->SetPipelineState(pass.pipeline);
    if (!bindings) ctx->CommitShaderResources(pass.resources, kTransition);
    unsigned lastMat = ~0u;
    for (const auto &item : items) {
        const auto &pr = *item.primitive;
        if (bindings && pr.material != lastMat) {
            ctx->CommitShaderResources((*bindings)[pr.material], kTransition);
            lastMat = pr.material;
        }
        DrawIndexedAttribs draw{pr.count, VT_UINT32, DRAW_FLAG_VERIFY_ALL};
        draw.FirstIndexLocation = pr.first;
        draw.FirstInstanceLocation = item.boneSlot;
        ctx->DrawIndexed(draw);
    }
}

std::vector<std::string> Scene::drawnRobotProfiles() const {
    std::array<bool, MaxDynamicRobots> drawn{};
    for (const auto *items : {&impl->frameRobotOpaqueDraws, &impl->frameRobotTransparentDraws})
        for (const auto &item : *items)
            drawn[(item.boneSlot - 1) / MaxRobotBonesPerRobot] = true;
    std::vector<std::string> profiles;
    for (size_t index = 0; index < drawn.size(); ++index)
        if (drawn[index]) profiles.push_back(impl->robots.at(index).profileId);
    return profiles;
}

bool Scene::Impl::prepareRobotsForFrame(Frame &f, const IndustrialView *sensor) {
    frameRobotOpaqueDraws.clear();
    frameRobotTransparentDraws.clear();
    frameRobotBlas.clear();
    std::array<BoneSlotGpu, MaxBoneSlots> gpuSlots{};
    for (auto &s : gpuSlots) {
        s.cur[0] = {1, 0, 0, 0}; s.cur[1] = {0, 1, 0, 0}; s.cur[2] = {0, 0, 1, 0};
        s.prev[0] = {1, 0, 0, 0}; s.prev[1] = {0, 1, 0, 0}; s.prev[2] = {0, 0, 1, 0};
    }
    bool anyMoved = !hasPriorBones;
    unsigned dynLightIdx = 0;
    const auto &robot = shared.robot.robot;

    if (robot.loaded) {
        const size_t activeRobots = std::min<size_t>(robots.size(), MaxDynamicRobots);
        std::array<InstanceMatrix, MaxRobotBonesPerRobot> nodeWorld{};
        for (size_t ri = 0; ri < activeRobots; ++ri) {
            const auto &r = robots[ri];
            if (!r.visible || (sensor && r.id == sensor->owner)) continue;
            float fraction = r.hpRatio;
            if (r.ledState == RobotLedState::Respawning) fraction = r.respawnProgress;
            if (r.ledState == RobotLedState::Penalty || r.ledState == RobotLedState::Offline) fraction = 1.f;
            fraction = std::clamp(fraction, 0.f, 1.f);
            f.robotLeds[ri] = {float(r.team), r.lightsOn ? 1.f : 0.f, fraction, float(r.ledState)};
            const auto model = robot.profiles.find(r.profileId);
            if (model == robot.profiles.end()) continue;
            const auto &rig = model->second;
            for (size_t ni = 0; ni < rig.nodeCount; ++ni) {
                const auto &node = robot.nodes[rig.firstNode + ni];
                if (auto ov = r.linkMatrices.find(node.name); ov != r.linkMatrices.end()) {
                    for (int row = 0; row < 3; ++row)
                        for (int col = 0; col < 4; ++col)
                            nodeWorld[ni].data[row][col] = ov->second[row * 4 + col];
                } else if (node.parent < 0) {
                    nodeWorld[ni] = chassisPoseMatrix(r.chassisPos, r.chassisYaw, r.chassisPitch, r.chassisRoll);
                } else {
                    InstanceMatrix local = translation(node.restTranslation[0], node.restTranslation[1], node.restTranslation[2]);
                    if (node.jointIndex >= 0) {
                        const auto ji = static_cast<size_t>(node.jointIndex);
                        float q = node.restValue;
                        if (ji < r.jointPositions.size()) q = r.jointPositions[ji];
                        q *= node.jointScale;
                        const auto &axis = node.axis;
                        const auto motion = node.slide ? translation(q * axis[0], q * axis[1], q * axis[2])
                                                       : rotationAxis({}, axis, q);
                        local = compose(local, motion);
                    }
                    nodeWorld[ni] = compose(nodeWorld[node.parent], local);
                }

                const unsigned slot = 1 + static_cast<unsigned>(ri * MaxRobotBonesPerRobot + ni);
                const InstanceMatrix &curM = nodeWorld[ni];
                const InstanceMatrix &prevM = hasPriorBones ? priorBoneTransforms[slot] : curM;
                const bool moved = !hasPriorBones || std::memcmp(curM.data, prevM.data, sizeof(curM.data)) != 0;
                anyMoved |= moved;
                auto &gs = gpuSlots[slot];
                for (int row = 0; row < 3; ++row) {
                    std::copy_n(curM.data[row], 4, gs.cur[row].begin());
                    std::copy_n(prevM.data[row], 4, gs.prev[row].begin());
                }
                // prevM aliases the history slot until the upload record is complete.
                if (!sensor) priorBoneTransforms[slot] = curM;
                gs.meta = {float(ri), moved ? 1.f : 0.f, 0.f, float(r.unitNumber)};

                const bool hideThisNode = !sensor && r.hidePitchInFpv && node.hideInFpv;
                if (!hideThisNode) {
                    for (const auto &pr : node.draws) frameRobotOpaqueDraws.push_back({&pr, slot});
                    for (const auto &pr : node.transparentDraws) frameRobotTransparentDraws.push_back({&pr, slot});
                }
                frameRobotBlas.push_back({static_cast<unsigned>(rig.firstNode + ni), static_cast<unsigned>(ri),
                                          !hideThisNode, curM});
            }

            if (r.ledState != RobotLedState::Off && rig.nodeCount) {
                for (size_t q = 0; q < rig.localLights.size() && dynLightIdx < MaxDynamicLights; ++q) {
                    const auto &ll = rig.localLights[q];
                    if (ll.area <= 1e-6f || (!r.lightsOn && q < 4)) continue;
                    const auto &bm = nodeWorld[ll.nodeIndex];
                    Vec wp{0, 0, 0, q == 4 ? ll.area * fraction : ll.area};
                    auto center = ll.position;
                    // Healing and respawn grow along local +Z, so their area centroid moves too.
                    if (q == 4 && (r.ledState == RobotLedState::Healing || r.ledState == RobotLedState::Respawning))
                        center[2] -= ll.halfWidth * (1.f - fraction);
                    Vec wd{0, 0, 0, float(ri * rig.localLights.size() + q)};
                    for (int row = 0; row < 3; ++row) {
                        wp[row] = bm.data[row][3];
                        wd[row] = 0.f;
                        for (int col = 0; col < 3; ++col) {
                            wp[row] += bm.data[row][col] * center[col];
                            wd[row] += bm.data[row][col] * ll.outward[col];
                        }
                    }
                    f.dynamicLightPos[dynLightIdx] = wp;
                    f.dynamicLightDir[dynLightIdx] = wd;
                    ++dynLightIdx;
                }
            }
        }
    }
    f.dynamicLightMeta = {float(dynLightIdx), 0.f, 0.f, 0.f};
    void *boneDst = nullptr;
    ctx->MapBuffer(boneBuffer, MAP_WRITE, MAP_FLAG_DISCARD, boneDst);
    if (!boneDst) throw std::runtime_error("Bone buffer upload failed");
    std::memcpy(boneDst, gpuSlots.data(), sizeof(gpuSlots));
    ctx->UnmapBuffer(boneBuffer, MAP_WRITE);
    if (sensor) return false;
    hasPriorBones = true;

    std::array<RobotBarGpu, MaxDynamicRobots> gpuBars{};
    activeOverheadBarCount = 0;
    const size_t barCount = std::min<size_t>(robots.size(), MaxDynamicRobots);
    for (size_t ri = 0; ri < barCount; ++ri) {
        const auto &r = robots[ri];
        if (!r.visible || !r.showHealthBar) continue;
        const float maxHp = r.maxHp > 1e-3f ? r.maxHp : 1.f;
        const float segs = std::clamp(std::round(maxHp / 100.f), 4.f, 10.f);
        const auto rig = robot.profiles.find(r.profileId);
        if (rig == robot.profiles.end()) continue;
        auto &b = gpuBars[activeOverheadBarCount++];
        const auto roof = rig->second.bodyHeight - rig->second.baseHeight;
        b.anchorAndVisible = {r.chassisPos[0], r.chassisPos[1] + roof + .082f, r.chassisPos[2], 1.f};
        b.hpAndMeta = {r.hpRatio, float(r.team ? 1 : 0), float(std::clamp(r.unitNumber, 0, 9)), r.lightsOn ? 0.f : 1.f};
        b.extra = {segs, 0.f, 0.f, 0.f};
    }
    if (overheadBarBuffer) {
        void *barDst = nullptr;
        ctx->MapBuffer(overheadBarBuffer, MAP_WRITE, MAP_FLAG_DISCARD, barDst);
        if (barDst) {
            std::memcpy(barDst, gpuBars.data(), sizeof(gpuBars));
            ctx->UnmapBuffer(overheadBarBuffer, MAP_WRITE);
        }
    }
    return anyMoved;
}
