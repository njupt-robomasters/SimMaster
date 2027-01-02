#include "scene_internal.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <stdexcept>

using namespace Diligent;
using namespace render::scene_detail;

void Scene::Impl::select(Quality next) {
    quality = next;
    const auto samples = next.samples;
    const auto format = activeSurfaceFormat();
    geometry.pipeline = make("GeometryVS", "GeometryPS", kGbufFormats, 5, true, true).pipeline;
    transparent.pipeline = make("GeometryVS", "TransparentPS", &format, 1, true, true, true, samples).pipeline;
    studioFloor.pipeline.Release();
    studioFloor.resources.Release();
    light.pipeline.Release();
    lightCutout.pipeline.Release();
    forward.pipeline.Release();
    forwardCutout.pipeline.Release();
    projectilePass.pipeline.Release();
    projectilePass.resources.Release();
    restingPass.pipeline.Release();
    restingPass.resources.Release();
    depthPreCutout.pipeline.Release();
    clearAllMaterialPassBindings(false);
    if (depthPreSamples != samples) {
        depthPrePass.pipeline.Release();
        depthPreSamples = 0;
    }
    if (!next.pbr) forward = make("ForwardVS", "ForwardPS", &format, 1, true, true, false, samples, true);
    else if (samples > 1) light = make("GeometryVS", "StudioPS", &format, 1, true, true, false, samples, true);
    if (!width) return;
    const auto key = std::make_pair(next.pbr, samples);
    if (targets.find(key) == targets.end()) targets.clear();
    if (next.pbr && !hdr) {
        hdr = texture("HDR radiance", width, height, TEX_FORMAT_RGBA16_FLOAT, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
    } else if (!next.pbr) {
        hdr.Release();
    }
    if (next.pbr && !parent && !bloom) {
        bloom = texture("Bloom highlights", std::max(1u, width / 4), std::max(1u, height / 4), TEX_FORMAT_RGBA16_FLOAT,
                        BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
    } else if (!next.pbr) {
        bloom.Release();
        bloomMips = {};
    }
    auto &target = targets[key];
    if (!target.depth) {
        target.depth = texture("Surface depth", width, height, TEX_FORMAT_D32_FLOAT, BIND_DEPTH_STENCIL, samples);
        if (samples > 1) {
            target.color = texture("Multisample color", width, height, format, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE, samples);
            if (next.pbr) {
                const auto linear = TEX_FORMAT_RGBA16_FLOAT;
                target.resolve = make("FullVS", "ResolvePS", &linear, 1, false, false);
                bind(target.resolve);
                setResource(target.resolve.resources, "LitSamples", srvOf(target.color));
            }
        } else if (next.pbr) {
            target.color = hdr;
        }
    }
    multisample = target.color;
    multisampleDepth = target.depth;
    resolvePass = target.resolve;
}

void Scene::Impl::changeQuality(Quality next) {
    const bool edgeDisabled = !next.edge && quality.edge;
    const bool aoDisabled = !next.ao && quality.ao;
    const unsigned nextShadowSize = desiredShadowSize(next.shadow);
    select(next);
    bindCoreMaterials();
    if (edgeDisabled) releaseSmaaResources();
    if (aoDisabled) releaseSsaoResources();
    if (nextShadowSize != shadowSize) {
        shadowSize = nextShadowSize;
        shadow = texture("Light depth", shadowSize, shadowSize, TEX_FORMAT_D32_FLOAT,
                         BIND_DEPTH_STENCIL | BIND_SHADER_RESOURCE);
        fixedShadow.Release();
        shadowReady = false;
        rasterDeferred.resources.Release();
        deferred[0].resources.Release();
        deferred[1].resources.Release();
    }
    if (width) {
        if (raw.visibility && raw.visibility->GetDesc().Width == rtWidth &&
            raw.visibility->GetDesc().Height == rtHeight)
            bindTraceInputs();
    }
}

void Scene::Impl::resize(unsigned ow, unsigned oh) {
    const auto [nextW, nextH] = desiredInternalSize(ow, oh);
    const auto nextRtSize = desiredRtSize(nextW, nextH, rt >= 2 ? rt : 2);
    const unsigned nextRtW = nextRtSize.first;
    const unsigned nextRtH = nextRtSize.second;
    const bool internalChanged = (nextW != width || nextH != height);
    const bool outChanged = (ow != outWidth || oh != outHeight);
    const bool rtChanged = (nextRtW != rtWidth || nextRtH != rtHeight);
    const bool needUpscale = (nextW != ow || nextH != oh);

    ctx->SetRenderTargets(0, nullptr, nullptr, kTransition);
    outWidth = ow;
    outHeight = oh;
    width = nextW;
    height = nextH;
    history = false;
    sequence = 0;

    for (auto &buffer : gbuf) buffer.Release();
    gbufDepth.Release();
    courtReflection.Release();
    mirrorDepth.Release();
    hdr.Release();
    bloom.Release();
    smaaOut.Release();
    upscaled.Release();
    targets.clear();
    releaseSsaoResources();
    rasterDeferred.resources.Release();
    deferred[0].resources.Release();
    deferred[1].resources.Release();
    meterPass.resources.Release();
    bloomPass.resources.Release();
    bloomMips = {};
    output.resources.Release();
    debug.resources.Release();
    displayPass.resources.Release();
    displayBoundSource = nullptr;
    easuPass.resources.Release();
    rcasPass.resources.Release();
    easuBoundSource = nullptr;
    smaaEdgePass.resources.Release();
    smaaWeightPass.resources.Release();
    smaaBlendPass.resources.Release();
    smaaBoundSource = nullptr;
    if (internalChanged || outChanged) {
        smaaEdges.Release();
        smaaBlend.Release();
    }
    auto clearFwd = [](MaterialBindings &mb) {
        mb.forwardMaterials.clear();
        mb.tracedMaterials[0].clear();
        mb.tracedMaterials[1].clear();
    };
    clearFwd(venueBindings);
    clearFwd(robotBindings);
    for (auto &[_, entry] : arenaCache) clearFwd(entry->bindings);

    const bool needFullGbuf = (rt >= 2 || raw.visibility || (quality.pbr && quality.samples == 1));
    if (needFullGbuf) allocateGeometry(width, height);
    if (needUpscale) {
        gbufDepth = texture("Internal depth", width, height, TEX_FORMAT_D32_FLOAT, BIND_DEPTH_STENCIL);
        smaaOut = texture("SMAA internal output", width, height, colorFormat, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
        upscaled = texture("EASU upscaled", outWidth, outHeight, colorFormat, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
    }
    if (quality.pbr) {
        hdr = texture("HDR radiance", width, height, TEX_FORMAT_RGBA16_FLOAT, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
        if (!parent)
            bloom = texture("Bloom highlights", std::max(1u, width / 4), std::max(1u, height / 4), TEX_FORMAT_RGBA16_FLOAT,
                            BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
    }
    mapped = texture("Tone mapped", width, height, colorFormat, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
    if (quality.pbr) ensurePostPasses();
    select(quality);
    if (!active->bindings.forwardMaterials.empty()) bindForwardInputs();
    if (rt >= 2 || raw.visibility) {
        initializeRays([&] {
            if (rtChanged || !raw.visibility) {
                rtWidth = nextRtW;
                rtHeight = nextRtH;
                rayTargets();
            } else {
                bindRayComputeResources();
                bindTraceInputs();
            }
        });
    } else {
        rtWidth = nextRtW;
        rtHeight = nextRtH;
    }
    render::logMsg(render::LogLevel::Debug, "render_targets out=", outWidth, "x", outHeight,
                      " internal=", width, "x", height, " rt=", rtWidth, "x", rtHeight,
                      " msaa=", quality.samples, " hdrFmt=", int(forwardFormat));
}

void Scene::Impl::bindRayComputeResources() {
    if (!trace.pipeline || !filters[0].pipeline || !compactLights.pipeline || !raw.visibility || !gbuf[0] || !accel) return;
    auto &arena = activeArena();
    auto uav = [](ITexture *t) { return t->GetDefaultView(TEXTURE_VIEW_UNORDERED_ACCESS); };

    if (!active->activeEmitters && parent && parent->active && parent->active->activeEmitters) {
        active->activeEmitters = parent->active->activeEmitters;
        active->activeLightCells = parent->active->activeLightCells;
    }
    if (!active->activeEmitters) {
        auto makeRwCopy = [&](IBuffer *src, const char *name) {
            BufferDesc d = src->GetDesc();
            d.Name = name;
            d.Usage = USAGE_DEFAULT;
            d.BindFlags = BIND_SHADER_RESOURCE | BIND_UNORDERED_ACCESS;
            RefCntAutoPtr<IBuffer> dst;
            dev->CreateBuffer(d, nullptr, &dst);
            if (!dst) throw std::runtime_error(std::string("Failed to allocate ") + name);
            return dst;
        };
        active->activeEmitters = makeRwCopy(arena.emitters, "Active LED emitters");
        active->activeLightCells = makeRwCopy(arena.lightCells, "Active LED cell ranges");
        if (parent && parent->active && !parent->active->activeEmitters) {
            parent->active->activeEmitters = active->activeEmitters;
            parent->active->activeLightCells = active->activeLightCells;
        }
    }
    Impl *lightOwner = parent ? parent : this;
    lightOwner->lightCellsDirty = true;
    lightOwner->hasLastLightState = false;

    compactLights.resources.Release();
    compactLights.pipeline->CreateShaderResourceBinding(&compactLights.resources, true);
    if (!compactLights.resources) throw std::runtime_error("CompactLightCellsCS resource binding failed");
    setResource(compactLights.resources, "Frame", frame, SHADER_TYPE_COMPUTE);
    setResource(compactLights.resources, "Emitters", arena.emitters->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE), SHADER_TYPE_COMPUTE);
    setResource(compactLights.resources, "LightCells", arena.lightCells->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE), SHADER_TYPE_COMPUTE);
    setResource(compactLights.resources, "ActiveEmitters", active->activeEmitters->GetDefaultView(BUFFER_VIEW_UNORDERED_ACCESS), SHADER_TYPE_COMPUTE);
    setResource(compactLights.resources, "ActiveLightCells", active->activeLightCells->GetDefaultView(BUFFER_VIEW_UNORDERED_ACCESS), SHADER_TYPE_COMPUTE);

    trace.resources.Release();
    trace.pipeline->CreateShaderResourceBinding(&trace.resources, true);
    if (!trace.resources) throw std::runtime_error("TraceCS resource binding failed");
    setResource(trace.resources, "Frame", frame, SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "World", accel->top, SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "Result", uav(raw.visibility), SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "Specular", uav(raw.specular), SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "Diffuse", uav(raw.diffuse), SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "Environment", srvOf(shared.environment), SHADER_TYPE_COMPUTE);
    ITexture *paint = (arena.floorPrintMap >= 0 && static_cast<size_t>(arena.floorPrintMap) < arena.textures.size())
                          ? arena.textures[arena.floorPrintMap].RawPtr()
                          : (!arena.textures.empty() ? arena.textures.front().RawPtr() : shared.armorAtlas.RawPtr());
    setResource(trace.resources, "ArmorMask", srvOf(shared.armorAtlas), SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "FieldPaint", srvOf(paint), SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "Albedo", srvOf(gbuf[0]), SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "Normals", srvOf(gbuf[1]), SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "Glow", srvOf(gbuf[4]), SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "DepthZ", srvOf(gbuf[2]), SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "Emitters", active->activeEmitters->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE), SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "LightCells", active->activeLightCells->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE), SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "Surfaces", accel->surfaces->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE), SHADER_TYPE_COMPUTE);
    setResource(trace.resources, "Palette", accel->materials->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE), SHADER_TYPE_COMPUTE);

    for (unsigned slot = 0; slot < 2; ++slot) {
        auto &fresh = filtered[slot], &last = filtered[1 - slot];
        filters[slot].resources.Release();
        filters[slot].pipeline->CreateShaderResourceBinding(&filters[slot].resources, true);
        if (!filters[slot].resources) throw std::runtime_error("FilterCS resource binding failed");
        auto *r = filters[slot].resources.RawPtr();
        setResource(r, "Frame", frame, SHADER_TYPE_COMPUTE);
        setResource(r, "Result", uav(fresh.visibility), SHADER_TYPE_COMPUTE);
        setResource(r, "RawVA", srvOf(raw.visibility), SHADER_TYPE_COMPUTE);
        setResource(r, "RawSpec", srvOf(raw.specular), SHADER_TYPE_COMPUTE);
        setResource(r, "RawGI", srvOf(raw.diffuse), SHADER_TYPE_COMPUTE);
        setResource(r, "OldVA", srvOf(last.visibility), SHADER_TYPE_COMPUTE);
        setResource(r, "OldSpec", srvOf(last.specular), SHADER_TYPE_COMPUTE);
        setResource(r, "OldGI", srvOf(last.diffuse), SHADER_TYPE_COMPUTE);
        setResource(r, "OldGuide", srvOf(guide[1 - slot]), SHADER_TYPE_COMPUTE);
        setResource(r, "Guide", uav(guide[slot]), SHADER_TYPE_COMPUTE);
        setResource(r, "DepthZ", srvOf(gbuf[2]), SHADER_TYPE_COMPUTE);
        setResource(r, "Normals", srvOf(gbuf[1]), SHADER_TYPE_COMPUTE);
        setResource(r, "Velocity", srvOf(gbuf[3]), SHADER_TYPE_COMPUTE);
        setResource(r, "FilterSpec", uav(fresh.specular), SHADER_TYPE_COMPUTE);
        setResource(r, "FilterGI", uav(fresh.diffuse), SHADER_TYPE_COMPUTE);
    }
}

void Scene::Impl::rayTargets() {
    if (!trace.pipeline && parent && parent->trace.pipeline) {
        trace.pipeline = parent->trace.pipeline;
        compactLights.pipeline = parent->compactLights.pipeline;
        filters[0].pipeline = parent->filters[0].pipeline;
        filters[1].pipeline = parent->filters[1].pipeline;
    }
    if (!trace.pipeline) {
        const auto rtPipeStart = std::chrono::steady_clock::now();
        // Commit a complete set only after all three shader and PSO status checks pass.
        std::vector<std::pair<SHADER_TYPE, const char *>> batch;
        for (const auto *entry : rayShaders) batch.emplace_back(SHADER_TYPE_COMPUTE, entry);
        compileShaderBatch(batch, 86, 9);
        auto lights = compute("CompactLightCellsCS");
        auto tracing = compute("TraceCS", true);
        auto filter = compute("FilterCS");
        compactLights = std::move(lights);
        trace = std::move(tracing);
        filters[0] = std::move(filter);
        filters[1].pipeline = filters[0].pipeline;
        render::logMsg(render::LogLevel::Info, "ray_pipelines_ms=",
                          std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - rtPipeStart).count());
    }
    auto target = [&](const char *name, TEXTURE_FORMAT format) {
        return texture(name, rtWidth, rtHeight, format, BIND_SHADER_RESOURCE | BIND_UNORDERED_ACCESS | BIND_RENDER_TARGET);
    };
    for (RayBuffers *b : {&raw, &filtered[0], &filtered[1]}) {
        b->visibility = target("Shadow and AO", TEX_FORMAT_RG16_FLOAT);
        b->specular = target("Reflected radiance", TEX_FORMAT_RGBA16_FLOAT);
        b->diffuse = target("Diffuse bounce", TEX_FORMAT_RGBA16_FLOAT);
    }
    for (auto &g : guide) g = target("Reprojection geometry", TEX_FORMAT_RGBA16_FLOAT);
    bindRayComputeResources();
    bindTraceInputs();
}

void Scene::Impl::dispatchBound(Pass &pass, unsigned w, unsigned h) {
    ctx->SetPipelineState(pass.pipeline);
    ctx->CommitShaderResources(pass.resources, kTransition);
    ctx->DispatchCompute({(w + 7) / 8, (h + 7) / 8, 1});
}

void Scene::Impl::allocateGeometry(unsigned w, unsigned h) {
    for (int i = 0; i < 5; ++i)
        if (!gbuf[i] || gbuf[i]->GetDesc().Width != w || gbuf[i]->GetDesc().Height != h)
            gbuf[i] = texture(kGbufNames[i], w, h, kGbufFormats[i], BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
    if (debug.pipeline) {
        bind(debug);
        for (int i = 0; i < 5; ++i) setResource(debug.resources, kGbufNames[i], srvOf(gbuf[i]));
    }
}

void Scene::Impl::allocateDepthNormals(unsigned w, unsigned h) {
    for (int i : {1, 2})
        if (!gbuf[i] || gbuf[i]->GetDesc().Width != w || gbuf[i]->GetDesc().Height != h)
            gbuf[i] = texture(kGbufNames[i], w, h, kGbufFormats[i], BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
}

void Scene::Impl::fullscreen(Pass &pass, ITextureView *target) {
    const auto &targetDesc = target->GetTexture()->GetDesc();
    Viewport viewport{};
    viewport.Width = static_cast<float>(targetDesc.Width);
    viewport.Height = static_cast<float>(targetDesc.Height);
    viewport.MaxDepth = 1.f;
    ctx->SetViewports(1, &viewport, targetDesc.Width, targetDesc.Height);
    Rect scissor{0, 0, static_cast<Int32>(targetDesc.Width), static_cast<Int32>(targetDesc.Height)};
    ctx->SetScissorRects(1, &scissor, 0, 0);
    ctx->SetRenderTargets(1, &target, nullptr, kTransition);
    ctx->SetPipelineState(pass.pipeline);
    ctx->CommitShaderResources(pass.resources, kTransition);
    ctx->Draw(DrawAttribs{3, kDrawFlags});
}
