#include "scene_internal.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <stdexcept>

using namespace Diligent;
using namespace simrender::scene_detail;

void Scene::Impl::bind(Pass &p) {
    p.resources.Release();
    p.pipeline->CreateShaderResourceBinding(&p.resources, true);
    if (!p.resources) throw std::runtime_error("Resource binding failed");
    setResource(p.resources, "Frame", frame, SHADER_TYPE_VERTEX);
    setResource(p.resources, "Frame", frame);
    if (&p == &geometry || &p == &light) setResource(p.resources, "SurfaceNoise", srvOf(surfaceNoise));
    if (boneBuffer) {
        auto *boneSrv = boneBuffer->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE);
        setResource(p.resources, "BoneTransforms", boneSrv, SHADER_TYPE_VERTEX);
        setResource(p.resources, "BoneTransforms", boneSrv);
    }
}

void Scene::Impl::createMaterialConstantBuffers(const std::vector<Material> &srcMats, MaterialBindings &dst) {
    dst.materialBuffers.clear();
    dst.materialBuffers.reserve(srcMats.size());
    for (const auto &m : srcMats) {
        BufferDesc desc{};
        desc.Size = 64;
        desc.BindFlags = BIND_UNIFORM_BUFFER;
        desc.Usage = USAGE_IMMUTABLE;
        BufferData data{m.base.data(), 64};
        RefCntAutoPtr<IBuffer> cb;
        dev->CreateBuffer(desc, &data, &cb);
        if (!cb) throw std::runtime_error("Missing material constants");
        dst.materialBuffers.push_back(cb);
    }
}

void Scene::Impl::bindCoreMaterialsFor(const std::vector<Material> &srcMats,
                                       const std::vector<RefCntAutoPtr<ITexture>> &srcTex,
                                       MaterialBindings &dst) {
    dst.materials.clear();
    dst.materials.reserve(srcMats.size());
    const char *t[] = {"BaseMap", "NormalMap", "MrMap", "EmissionMap"};
    for (size_t i = 0; i < srcMats.size(); ++i) {
        const auto &m = srcMats[i];
        auto &cb = dst.materialBuffers[i];
        auto &pass = m.alphaBlend ? transparent : geometry;
        bind(pass);
        setResource(pass.resources, "Surface", cb);
        setResource(pass.resources, "Surface", cb, SHADER_TYPE_VERTEX);
        for (int j = 0; j < 4; j++) setResource(pass.resources, t[j], srvOf(srcTex[m.maps[j]]));
        dst.materials.push_back(pass.resources);
    }
}

void Scene::Impl::bindCoreMaterials() {
    if (shared.venue.loaded) bindCoreMaterialsFor(shared.venue.materials, shared.venue.textures, venueBindings);
    if (shared.robot.robot.loaded) bindCoreMaterialsFor(shared.robot.materials, shared.robot.textures, robotBindings);
    for (auto &[_, entry] : arenaCache) {
        bindCoreMaterialsFor(entry->asset->materials, entry->asset->textures, entry->bindings);
    }
}

void Scene::Impl::clearAllMaterialPassBindings(bool includeCore) {
    auto clearOne = [&](MaterialBindings &mb) {
        if (includeCore) mb.materials.clear();
        mb.shadowMaterials.clear();
        mb.depthMaterials.clear();
        mb.depthPreMaterials.clear();
        mb.depthPreCutoutMaterials.clear();
        mb.cadMaterials.clear();
        mb.sensorMaterials.clear();
        mb.forwardMaterials.clear();
        mb.tracedMaterials[0].clear();
        mb.tracedMaterials[1].clear();
    };
    clearOne(venueBindings);
    clearOne(robotBindings);
    for (auto &[_, entry] : arenaCache) clearOne(entry->bindings);
}

void Scene::Impl::ensureVertexOnlyBindings(Pass &pass, MaterialBindings &mb,
                                           std::vector<RefCntAutoPtr<IShaderResourceBinding>> &dst) {
    if (!dst.empty() || mb.materialBuffers.empty()) return;
    dst.reserve(mb.materialBuffers.size());
    for (size_t i = 0; i < mb.materialBuffers.size(); ++i) {
        bind(pass);
        setResource(pass.resources, "Surface", mb.materialBuffers[i], SHADER_TYPE_VERTEX);
        dst.push_back(pass.resources);
    }
}

void Scene::Impl::ensureDepthOnly() {
    if (!depthOnly.pipeline) {
        const TEXTURE_FORMAT fmts[2] = {kGbufFormats[1], kGbufFormats[2]};
        depthOnly = make("GeometryVS", "DepthPS", fmts, 2, true, true);
        bind(depthOnly);
    }
    ensureVertexOnlyBindings(depthOnly, active->bindings, active->bindings.depthMaterials);
    if (shared.venue.loaded) ensureVertexOnlyBindings(depthOnly, venueBindings, venueBindings.depthMaterials);
    if (shared.robot.robot.loaded) ensureVertexOnlyBindings(depthOnly, robotBindings, robotBindings.depthMaterials);
}

void Scene::Impl::ensureShadowPass() {
    if (!shadowPass.pipeline) {
        shadowPass = make("ShadowVS", nullptr, nullptr, 0, true, true);
        bind(shadowPass);
    }
    ensureVertexOnlyBindings(shadowPass, active->bindings, active->bindings.shadowMaterials);
    if (shared.robot.robot.loaded) ensureVertexOnlyBindings(shadowPass, robotBindings, robotBindings.shadowMaterials);
}

void Scene::Impl::ensureDebugPass() {
    if (!debug.pipeline) debug = make("FullVS", "DebugPS", &colorFormat, 1, false, false);
    if (!debug.resources && gbuf[0]) {
        bind(debug);
        for (int i = 0; i < 5; ++i) setResource(debug.resources, kGbufNames[i], srvOf(gbuf[i]));
    }
}

void Scene::Impl::ensureDisplayPass() {
    if (!displayPass.pipeline) displayPass = make("FullVS", "DisplayPS", &colorFormat, 1, false, false);
}

void Scene::Impl::upscaleTo(ITexture *sourceTex, ITextureView *target, bool skipSharpen) {
    if (!easuPass.pipeline) easuPass = make("FullVS", "EasuPS", &colorFormat, 1, false, false);
    if (!easuPass.resources || easuBoundSource != sourceTex) {
        bind(easuPass);
        setResource(easuPass.resources, "DisplayImage", srvOf(sourceTex));
        easuBoundSource = sourceTex;
    }
    if (skipSharpen || !upscaled) {
        fullscreen(easuPass, target);
        return;
    }
    if (!rcasPass.pipeline) rcasPass = make("FullVS", "RcasPS", &colorFormat, 1, false, false);
    if (!rcasPass.resources) {
        bind(rcasPass);
        setResource(rcasPass.resources, "DisplayImage", srvOf(upscaled));
    }
    fullscreen(easuPass, upscaled->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
    fullscreen(rcasPass, target);
}

void Scene::Impl::ensureStudioFloor() {
    if (!studioFloor.pipeline) {
        const auto fmt = activeSurfaceFormat();
        studioFloor = make("FullVS", "StudioFloorPS", &fmt, 1, false, false, false, quality.samples);
        bind(studioFloor);
    }
}

void Scene::Impl::ensureDepthPrePass(unsigned samples) {
    if (!depthPrePass.pipeline || depthPreSamples != samples) {
        depthPrePass = make("DepthPreVS", nullptr, nullptr, 0, true, true, false, samples, false);
        depthPreCutout.pipeline.Release();
        venueBindings.depthPreMaterials.clear();
        robotBindings.depthPreMaterials.clear();
        for (auto &[_, entry] : arenaCache) {
            entry->bindings.depthPreMaterials.clear();
            entry->bindings.depthPreCutoutMaterials.clear();
        }
        depthPreSamples = samples;
    }
    ensureVertexOnlyBindings(depthPrePass, active->bindings, active->bindings.depthPreMaterials);
    if (shared.venue.loaded) ensureVertexOnlyBindings(depthPrePass, venueBindings, venueBindings.depthPreMaterials);
    if (shared.robot.robot.loaded) ensureVertexOnlyBindings(depthPrePass, robotBindings, robotBindings.depthPreMaterials);

    auto &arena = activeArena();
    if (!arena.cutoutDraws.empty()) {
        if (!depthPreCutout.pipeline)
            depthPreCutout = make("GeometryVS", "CutoutDepthPS", nullptr, 0, true, true, false, samples, false);
        if (active->bindings.depthPreCutoutMaterials.empty()) {
            active->bindings.depthPreCutoutMaterials.reserve(arena.materials.size());
            for (size_t i = 0; i < arena.materials.size(); ++i) {
                bind(depthPreCutout);
                setResource(depthPreCutout.resources, "Surface", active->bindings.materialBuffers[i], SHADER_TYPE_VERTEX);
                setResource(depthPreCutout.resources, "Surface", active->bindings.materialBuffers[i]);
                setResource(depthPreCutout.resources, "BaseMap", srvOf(arena.textures[arena.materials[i].maps[0]]));
                active->bindings.depthPreCutoutMaterials.push_back(depthPreCutout.resources);
            }
        }
    }
}

void Scene::Impl::ensureForwardPassFor(Pass &pass, const std::vector<Material> &srcMats,
                                       const std::vector<RefCntAutoPtr<ITexture>> &srcTex,
                                       MaterialBindings &mb) {
    auto &bindings = &pass == &sensorPass ? mb.sensorMaterials : mb.cadMaterials;
    if (!bindings.empty() || srcMats.empty()) return;
    bindings.reserve(srcMats.size());
    const char *t[] = {"BaseMap", "NormalMap", "MrMap", "EmissionMap"};
    for (size_t i = 0; i < srcMats.size(); ++i) {
        const auto &m = srcMats[i];
        auto &cb = mb.materialBuffers[i];
        bind(pass);
        setResource(pass.resources, "Surface", cb);
        setResource(pass.resources, "Surface", cb, SHADER_TYPE_VERTEX);
        for (int map = 0; map < 4; ++map) setResource(pass.resources, t[map], srvOf(srcTex[m.maps[map]]));
        bindings.push_back(pass.resources);
    }
}

void Scene::Impl::ensureForwardPass(Pass &pass) {
    if (!pass.pipeline) {
        const bool sensor = &pass == &sensorPass;
        pass = make("ForwardVS", "ForwardPS", &colorFormat, 1, true, true, false, sensor ? 1 : quality.samples, !sensor);
    }
    auto &arena = activeArena();
    ensureForwardPassFor(pass, arena.materials, arena.textures, active->bindings);
    if (shared.venue.loaded) ensureForwardPassFor(pass, shared.venue.materials, shared.venue.textures, venueBindings);
    if (shared.robot.robot.loaded) ensureForwardPassFor(pass, shared.robot.materials, shared.robot.textures, robotBindings);
}

void Scene::Impl::ensurePostPasses() {
    const auto linear = TEX_FORMAT_RGBA16_FLOAT;
    bool created = false;
    if (!meterPass.pipeline) { meterPass = make("FullVS", "MeterPS", &linear, 1, false, false); created = true; }
    if (!bloomPass.pipeline) { bloomPass = make("FullVS", "BloomPS", &linear, 1, false, false); created = true; }
    if (!output.pipeline) { output = make("FullVS", "OutputPS", &colorFormat, 1, false, false); created = true; }
    if ((created || !meterPass.resources || !bloomPass.resources || !output.resources) && width && gbuf[0] && hdr && bloom) {
        for (auto *p : {&meterPass, &bloomPass, &output}) {
            bind(*p);
            for (int i = 0; i < 5; i++) setResource(p->resources, kGbufNames[i], srvOf(gbuf[i]));
        }
        setResource(meterPass.resources, "Hdr", srvOf(hdr));
        setResource(bloomPass.resources, "Meter", srvOf(meter));
        setResource(output.resources, "Meter", srvOf(meter));
        setResource(bloomPass.resources, "Hdr", srvOf(hdr));
        setResource(output.resources, "Hdr", srvOf(hdr));
        setResource(output.resources, "Bloom", srvOf(bloom));
    }
}

void Scene::Impl::drawBloom(bool industrial) {
    if (industrial) {
        fullscreen(bloomPass, bloom->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
        return;
    }
    // Separate mip targets avoid sampling from an attachment that the backend
    // is still writing. The smallest mip starts the tent reconstruction.
    if (!bloomMips.front().highlights) {
        constexpr auto format = TEX_FORMAT_RGBA16_FLOAT;
        unsigned w = bloom->GetDesc().Width, h = bloom->GetDesc().Height;
        for (size_t i = 0; i < bloomMips.size(); ++i) {
            auto &level = bloomMips[i];
            level.highlights = texture("Bloom reduction", w, h, format, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
            level.reduce = make("FullVS", i ? "BloomReducePS" : "BloomPS", &format, 1, false, false);
            bind(level.reduce);
            setResource(level.reduce.resources, "Hdr", srvOf(i ? bloomMips[i - 1].highlights : hdr));
            if (!i) setResource(level.reduce.resources, "Meter", srvOf(meter));
            w = std::max(w / 2, 1u);
            h = std::max(h / 2, 1u);
        }
        ITexture *coarse = bloomMips.back().highlights;
        for (size_t i = bloomMips.size() - 1; i > 0; --i) {
            auto &level = bloomMips[i - 1];
            const auto &desc = level.highlights->GetDesc();
            level.filtered = i == 1 ? bloom : texture("Bloom tent", desc.Width, desc.Height, format,
                                                      BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
            level.reconstruct = make("FullVS", "BloomTentPS", &format, 1, false, false);
            bind(level.reconstruct);
            setResource(level.reconstruct.resources, "Hdr", srvOf(level.highlights));
            setResource(level.reconstruct.resources, "Bloom", srvOf(coarse));
            coarse = level.filtered;
        }
    }
    for (auto &level : bloomMips)
        fullscreen(level.reduce, level.highlights->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
    for (size_t i = bloomMips.size() - 1; i > 0; --i) {
        auto &level = bloomMips[i - 1];
        fullscreen(level.reconstruct, level.filtered->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
    }
}

void Scene::Impl::setViewport(unsigned vw, unsigned vh) {
    Viewport viewport{};
    viewport.Width = static_cast<float>(vw);
    viewport.Height = static_cast<float>(vh);
    viewport.MaxDepth = 1.f;
    ctx->SetViewports(1, &viewport, vw, vh);
    Rect scissor{0, 0, static_cast<Int32>(vw), static_cast<Int32>(vh)};
    ctx->SetScissorRects(1, &scissor, 0, 0);
}

void Scene::Impl::releaseSsaoResources() {
    ssaoRaw.Release();
    ssaoBlurTmp.Release();
    ssaoFiltered.Release();
    ssaoPass.resources.Release();
    ssaoBlurH.resources.Release();
    ssaoBlurV.resources.Release();
}

void Scene::Impl::ensureSsaoPasses() {
    if (!width || !height || !gbuf[1] || !gbuf[2]) return;
    const auto aoFmt = TEX_FORMAT_R8_UNORM;
    if (!ssaoPass.pipeline) ssaoPass = make("FullVS", "SsaoPS", &aoFmt, 1, false, false);
    if (!ssaoBlurH.pipeline) ssaoBlurH = make("FullVS", "SsaoBlurHPS", &aoFmt, 1, false, false);
    if (!ssaoBlurV.pipeline) ssaoBlurV = make("FullVS", "SsaoBlurVPS", &aoFmt, 1, false, false);
    bool recreated = false;
    if (!ssaoRaw || ssaoRaw->GetDesc().Width != width || ssaoRaw->GetDesc().Height != height) {
        ssaoRaw = texture("SSAO raw", width, height, aoFmt, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
        ssaoBlurTmp = texture("SSAO blur H", width, height, aoFmt, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
        ssaoFiltered = texture("SSAO filtered", width, height, aoFmt, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
        recreated = true;
    }
    if (recreated || !ssaoPass.resources || !ssaoBlurH.resources || !ssaoBlurV.resources) {
        bind(ssaoPass);
        setResource(ssaoPass.resources, "DepthZ", srvOf(gbuf[2]));
        setResource(ssaoPass.resources, "Normals", srvOf(gbuf[1]));

        bind(ssaoBlurH);
        setResource(ssaoBlurH.resources, "SsaoInput", srvOf(ssaoRaw));
        setResource(ssaoBlurH.resources, "DepthZ", srvOf(gbuf[2]));
        setResource(ssaoBlurH.resources, "Normals", srvOf(gbuf[1]));

        bind(ssaoBlurV);
        setResource(ssaoBlurV.resources, "SsaoInput", srvOf(ssaoBlurTmp));
        setResource(ssaoBlurV.resources, "DepthZ", srvOf(gbuf[2]));
        setResource(ssaoBlurV.resources, "Normals", srvOf(gbuf[1]));

        if (!active->bindings.forwardMaterials.empty()) bindForwardInputs();
        rasterDeferred.resources.Release();
    }
}

void Scene::Impl::releaseSmaaResources() {
    smaaEdges.Release();
    smaaBlend.Release();
    smaaEdgePass.resources.Release();
    smaaWeightPass.resources.Release();
    smaaBlendPass.resources.Release();
    smaaBoundSource = nullptr;
}

void Scene::Impl::ensureSmaaPasses(ITexture *sourceTex) {
    if (!sourceTex || !width || !height) return;
    const auto rgFmt = TEX_FORMAT_RG8_UNORM;
    const auto rgbaFmt = TEX_FORMAT_RGBA8_UNORM;
    if (!smaaEdgePass.pipeline) smaaEdgePass = make("FullVS", "SmaaEdgePS", &rgFmt, 1, false, false);
    if (!smaaWeightPass.pipeline) smaaWeightPass = make("FullVS", "SmaaWeightPS", &rgbaFmt, 1, false, false);
    if (!smaaBlendPass.pipeline) smaaBlendPass = make("FullVS", "SmaaBlendPS", &colorFormat, 1, false, false);
    bool texRecreated = false;
    if (!smaaEdges || smaaEdges->GetDesc().Width != width || smaaEdges->GetDesc().Height != height) {
        smaaEdges = texture("SMAA edges", width, height, rgFmt, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
        smaaBlend = texture("SMAA blend weights", width, height, rgbaFmt, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
        texRecreated = true;
    }
    if (texRecreated || !smaaWeightPass.resources) {
        bind(smaaWeightPass);
        setResource(smaaWeightPass.resources, "SmaaEdges", srvOf(smaaEdges));
    }
    if (texRecreated || smaaBoundSource != sourceTex || !smaaEdgePass.resources || !smaaBlendPass.resources) {
        bind(smaaEdgePass);
        setResource(smaaEdgePass.resources, "Mapped", srvOf(sourceTex));
        bind(smaaBlendPass);
        setResource(smaaBlendPass.resources, "Mapped", srvOf(sourceTex));
        setResource(smaaBlendPass.resources, "SmaaBlend", srvOf(smaaBlend));
        smaaBoundSource = sourceTex;
    }
}

void Scene::Impl::ensureLightPassFor(const std::vector<Material> &srcMats,
                                     const std::vector<RefCntAutoPtr<ITexture>> &srcTex,
                                     MaterialBindings &mb) {
    if (!mb.forwardMaterials.empty() || srcMats.empty()) return;
    auto &arena = activeArena();
    mb.forwardMaterials.reserve(srcMats.size());
    const char *t[] = {"BaseMap", "NormalMap", "MrMap", "EmissionMap"};
    for (size_t i = 0; i < srcMats.size(); ++i) {
        const auto &m = srcMats[i];
        auto &cb = mb.materialBuffers[i];
        bind(light);
        setResource(light.resources, "Surface", cb);
        setResource(light.resources, "Surface", cb, SHADER_TYPE_VERTEX);
        for (int j = 0; j < 4; j++) setResource(light.resources, t[j], srvOf(srcTex[m.maps[j]]));
        setResource(light.resources, "Emitters", arena.emitters->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE));
        setResource(light.resources, "LightCells", arena.lightCells->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE));
        mb.forwardMaterials.push_back(light.resources);
    }
    if (gbuf[2]) bindForwardInputsFor(mb);
}

void Scene::Impl::ensureLightPass() {
    if (!light.pipeline) {
        const auto fmt = activeSurfaceFormat();
        light = make("GeometryVS", "StudioPS", &fmt, 1, true, true, false, quality.samples, true);
    }
    auto &arena = activeArena();
    ensureLightPassFor(arena.materials, arena.textures, active->bindings);
    if (shared.venue.loaded) ensureLightPassFor(shared.venue.materials, shared.venue.textures, venueBindings);
    if (shared.robot.robot.loaded) ensureLightPassFor(shared.robot.materials, shared.robot.textures, robotBindings);
}

void Scene::Impl::bindForwardInputsFor(MaterialBindings &mb) {
    ITexture *aoTex = ssaoFiltered ? ssaoFiltered.RawPtr() : gbuf[1].RawPtr();
    for (auto &binding : mb.forwardMaterials) {
        setResource(binding, "Normals", srvOf(gbuf[1]));
        setResource(binding, "DepthZ", srvOf(gbuf[2]));
        setResource(binding, "Environment", srvOf(shared.environment));
        setResource(binding, "Shadow", srvOf(shadow));
        setResource(binding, "CourtReflection", srvOf(courtReflection));
        setResource(binding, "SsaoMap", srvOf(aoTex));
        for (const auto *name : {"VisibilityAO", "SpecularLight", "DiffuseLight", "RawVisibilityAO", "RawSpecular", "RawDiffuse", "RayGuide"})
            setResource(binding, name, srvOf(gbuf[1]));
    }
}

void Scene::Impl::bindForwardInputs() {
    bindForwardInputsFor(active->bindings);
    bindForwardInputsFor(venueBindings);
    bindForwardInputsFor(robotBindings);
}

void Scene::Impl::prepareDeferred(Pass &lighting) {
    auto &arena = activeArena();
    const auto format = TEX_FORMAT_RGBA16_FLOAT;
    ITexture *aoTex = ssaoFiltered ? ssaoFiltered.RawPtr() : gbuf[1].RawPtr();
    lighting = make("FullVS", "DeferredPS", &format, 1, false, false);
    bind(lighting);
    for (unsigned index = 0; index < 5; ++index) setResource(lighting.resources, kGbufNames[index], srvOf(gbuf[index]));
    setResource(lighting.resources, "Environment", srvOf(shared.environment));
    setResource(lighting.resources, "Shadow", srvOf(shadow));
    setResource(lighting.resources, "CourtReflection", srvOf(courtReflection));
    setResource(lighting.resources, "SsaoMap", srvOf(aoTex));
    setResource(lighting.resources, "Emitters", arena.emitters->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE));
    setResource(lighting.resources, "LightCells", arena.lightCells->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE));
}

void Scene::Impl::ensureRasterDeferred() {
    if (!rasterDeferred.pipeline || !rasterDeferred.resources) {
        prepareDeferred(rasterDeferred);
        for (const auto *name : {"VisibilityAO", "SpecularLight", "DiffuseLight", "RawVisibilityAO", "RawSpecular", "RawDiffuse", "RayGuide"})
            setResource(rasterDeferred.resources, name, srvOf(gbuf[1]));
    }
}

void Scene::Impl::bindTraceInputs() {
    auto clearTraced = [](MaterialBindings &mb) {
        mb.tracedMaterials[0].clear();
        mb.tracedMaterials[1].clear();
    };
    clearTraced(venueBindings);
    clearTraced(robotBindings);
    for (auto &[_, entry] : arenaCache) clearTraced(entry->bindings);

    for (unsigned slot = 0; slot < 2; ++slot) {
        const auto &signal = filtered[slot];
        auto &lighting = deferred[slot];
        prepareDeferred(lighting);
        setResource(lighting.resources, "VisibilityAO", srvOf(signal.visibility));
        setResource(lighting.resources, "SpecularLight", srvOf(signal.specular));
        setResource(lighting.resources, "DiffuseLight", srvOf(signal.diffuse));
        setResource(lighting.resources, "RawVisibilityAO", srvOf(raw.visibility));
        setResource(lighting.resources, "RawSpecular", srvOf(raw.specular));
        setResource(lighting.resources, "RawDiffuse", srvOf(raw.diffuse));
        setResource(lighting.resources, "RayGuide", srvOf(guide[slot]));
    }
}

void Scene::Impl::ensureTracedMaterialsFor(const std::vector<Material> &srcMats,
                                           const std::vector<RefCntAutoPtr<ITexture>> &srcTex,
                                           MaterialBindings &mb) {
    if ((!mb.tracedMaterials[0].empty() && !mb.tracedMaterials[1].empty()) || srcMats.empty()) return;
    auto &arena = activeArena();
    const char *maps[] = {"BaseMap", "NormalMap", "MrMap", "EmissionMap"};
    for (unsigned slot = 0; slot < mb.tracedMaterials.size(); ++slot) {
        auto &bindings = mb.tracedMaterials[slot];
        bindings.clear();
        bindings.reserve(srcMats.size());
        const auto &signal = filtered[slot];
        for (size_t i = 0; i < srcMats.size(); ++i) {
            bind(light);
            auto &b = light.resources;
            setResource(b, "Surface", mb.materialBuffers[i]);
            setResource(b, "Surface", mb.materialBuffers[i], SHADER_TYPE_VERTEX);
            for (unsigned j = 0; j < 4; ++j) setResource(b, maps[j], srvOf(srcTex[srcMats[i].maps[j]]));
            setResource(b, "Normals", srvOf(gbuf[1]));
            setResource(b, "DepthZ", srvOf(gbuf[2]));
            setResource(b, "Environment", srvOf(shared.environment));
            setResource(b, "Shadow", srvOf(shadow));
            setResource(b, "CourtReflection", srvOf(courtReflection));
            setResource(b, "SsaoMap", srvOf(ssaoFiltered ? ssaoFiltered.RawPtr() : gbuf[1].RawPtr()));
            setResource(b, "Emitters", arena.emitters->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE));
            setResource(b, "LightCells", arena.lightCells->GetDefaultView(BUFFER_VIEW_SHADER_RESOURCE));
            setResource(b, "VisibilityAO", srvOf(signal.visibility));
            setResource(b, "SpecularLight", srvOf(signal.specular));
            setResource(b, "DiffuseLight", srvOf(signal.diffuse));
            setResource(b, "RawVisibilityAO", srvOf(raw.visibility));
            setResource(b, "RawSpecular", srvOf(raw.specular));
            setResource(b, "RawDiffuse", srvOf(raw.diffuse));
            setResource(b, "RayGuide", srvOf(guide[slot]));
            bindings.push_back(b);
        }
    }
}

void Scene::Impl::ensureTracedMaterials() {
    if (!light.pipeline) {
        const auto fmt = activeSurfaceFormat();
        light = make("GeometryVS", "StudioPS", &fmt, 1, true, true, false, quality.samples, true);
    }
    auto &arena = activeArena();
    ensureTracedMaterialsFor(arena.materials, arena.textures, active->bindings);
    if (shared.venue.loaded) ensureTracedMaterialsFor(shared.venue.materials, shared.venue.textures, venueBindings);
    if (shared.robot.robot.loaded) ensureTracedMaterialsFor(shared.robot.materials, shared.robot.textures, robotBindings);
}
