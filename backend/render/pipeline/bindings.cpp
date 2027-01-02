#include "scene_internal.hpp"
#include "asset_io.hpp"

#include <stdexcept>

using namespace Diligent;
using namespace render::scene_detail;

namespace {
void bindSurface(IShaderResourceBinding *binding, IBuffer *constants, const Material &material,
                 const std::vector<RefCntAutoPtr<ITexture>> &textures) {
    constexpr const char *maps[] = {"BaseMap", "NormalMap", "MrMap", "EmissionMap"};
    setResource(binding, "Surface", constants);
    setResource(binding, "Surface", constants, SHADER_TYPE_VERTEX);
    for (size_t i = 0; i < material.maps.size(); ++i)
        setResource(binding, maps[i], srvOf(textures[material.maps[i]]));
}

void bindRasterSignals(IShaderResourceBinding *binding, ITexture *fallback) {
    for (const auto *name : {"VisibilityAO", "SpecularLight", "DiffuseLight", "RawVisibilityAO", "RawSpecular", "RawDiffuse", "RayGuide"})
        setResource(binding, name, srvOf(fallback));
}

template<class RayBuffers>
void bindRaySignals(IShaderResourceBinding *binding, const RayBuffers &signal, const RayBuffers &raw, ITexture *guide) {
    setResource(binding, "VisibilityAO", srvOf(signal.visibility));
    setResource(binding, "SpecularLight", srvOf(signal.specular));
    setResource(binding, "DiffuseLight", srvOf(signal.diffuse));
    setResource(binding, "RawVisibilityAO", srvOf(raw.visibility));
    setResource(binding, "RawSpecular", srvOf(raw.specular));
    setResource(binding, "RawDiffuse", srvOf(raw.diffuse));
    setResource(binding, "RayGuide", srvOf(guide));
}
} // namespace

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
    for (size_t i = 0; i < srcMats.size(); ++i) {
        const auto &m = srcMats[i];
        auto &cb = dst.materialBuffers[i];
        auto &pass = m.alphaBlend ? transparent : geometry;
        bind(pass);
        bindSurface(pass.resources, cb, m, srcTex);
        dst.materials.push_back(pass.resources);
    }
}

void Scene::Impl::bindCoreMaterials() {
    if (shared.venue.loaded()) bindCoreMaterialsFor(shared.venue.materials, shared.venue.textures, venueBindings);
    if (shared.robot.robot.loaded) bindCoreMaterialsFor(shared.robot.materials, shared.robot.textures, robotBindings);
    for (auto &[_, entry] : arenaCache) {
        bindCoreMaterialsFor(entry->asset->materials, entry->asset->textures, entry->bindings);
    }
}

void Scene::Impl::clearAllMaterialPassBindings(bool includeCore) {
    venueBindings.clearPassBindings(includeCore);
    robotBindings.clearPassBindings(includeCore);
    for (auto &[_, entry] : arenaCache) entry->bindings.clearPassBindings(includeCore);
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
    if (shared.venue.loaded()) ensureVertexOnlyBindings(depthOnly, venueBindings, venueBindings.depthMaterials);
    if (shared.robot.robot.loaded) ensureVertexOnlyBindings(depthOnly, robotBindings, robotBindings.depthMaterials);
}

void Scene::Impl::ensureGeometryRt() {
    if (!geometryRt.pipeline) {
        geometryRt = make("GeometryVS", "GeometryRtPS", kGbufFormats, 5, true, true);
    }
    auto bindRtSet = [&](const std::vector<Material> &srcMats,
                         const std::vector<RefCntAutoPtr<ITexture>> &srcTex,
                         MaterialBindings &mb) {
        if (!mb.rtMaterials.empty() || srcMats.empty()) return;
        mb.rtMaterials.reserve(srcMats.size());
        for (size_t i = 0; i < srcMats.size(); ++i) {
            const auto &m = srcMats[i];
            bind(geometryRt);
            setResource(geometryRt.resources, "Surface", mb.materialBuffers[i], SHADER_TYPE_VERTEX);
            setResource(geometryRt.resources, "Surface", mb.materialBuffers[i]);
            setResource(geometryRt.resources, "BaseMap", srvOf(srcTex[m.maps[0]]));
            setResource(geometryRt.resources, "NormalMap", srvOf(srcTex[m.maps[1]]));
            setResource(geometryRt.resources, "MrMap", srvOf(srcTex[m.maps[2]]));
            mb.rtMaterials.push_back(geometryRt.resources);
        }
    };
    auto &arena = activeArena();
    bindRtSet(arena.materials, arena.textures, active->bindings);
    if (shared.venue.loaded()) bindRtSet(shared.venue.materials, shared.venue.textures, venueBindings);
    if (shared.robot.robot.loaded) bindRtSet(shared.robot.materials, shared.robot.textures, robotBindings);
}

ITexture *Scene::Impl::activeShadowTexture() {
    if (parent && activeArena().arenaId != "lab_flat" && parent->shadow) return parent->shadow.RawPtr();
    if (!shadow) {
        shadow = texture("Light depth", shadowSize, shadowSize, TEX_FORMAT_D32_FLOAT,
                         BIND_DEPTH_STENCIL | BIND_SHADER_RESOURCE);
    }
    return shadow.RawPtr();
}

void Scene::Impl::ensureShadowPass() {
    if (!shadowPass.pipeline) {
        shadowPass = make("ShadowVS", nullptr, nullptr, 0, true, true);
        bind(shadowPass);
    }
    ensureVertexOnlyBindings(shadowPass, active->bindings, active->bindings.shadowMaterials);
    if (shared.robot.robot.loaded) ensureVertexOnlyBindings(shadowPass, robotBindings, robotBindings.shadowMaterials);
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
    if (shared.venue.loaded()) ensureVertexOnlyBindings(depthPrePass, venueBindings, venueBindings.depthPreMaterials);
    if (shared.robot.robot.loaded) ensureVertexOnlyBindings(depthPrePass, robotBindings, robotBindings.depthPreMaterials);

    auto &arena = activeArena();
    if (!arena.cutoutDraws.empty()) {
        if (!depthPreCutout.pipeline)
            depthPreCutout = make("GeometryVS", "CutoutDepthPS", nullptr, 0, true, true, false, samples, false);
        if (active->bindings.depthPreCutoutMaterials.empty()) {
            active->bindings.depthPreCutoutMaterials.resize(arena.materials.size());
            for (size_t i = 0; i < arena.materials.size(); ++i) {
                if (!arena.materials[i].alphaCutout) continue;
                bind(depthPreCutout);
                setResource(depthPreCutout.resources, "Surface", active->bindings.materialBuffers[i], SHADER_TYPE_VERTEX);
                setResource(depthPreCutout.resources, "Surface", active->bindings.materialBuffers[i]);
                setResource(depthPreCutout.resources, "BaseMap", srvOf(arena.textures[arena.materials[i].maps[0]]));
                active->bindings.depthPreCutoutMaterials[i] = depthPreCutout.resources;
            }
        }
    }
}

void Scene::Impl::ensureForwardPassFor(Pass &pass, const std::vector<Material> &srcMats,
                                       const std::vector<RefCntAutoPtr<ITexture>> &srcTex,
                                       MaterialBindings &mb) {
    auto &bindings = mb.cadMaterials;
    if (!bindings.empty() || srcMats.empty()) return;
    bindings.reserve(srcMats.size());
    for (size_t i = 0; i < srcMats.size(); ++i) {
        const auto &m = srcMats[i];
        auto &cb = mb.materialBuffers[i];
        bind(pass);
        bindSurface(pass.resources, cb, m, srcTex);
        bindings.push_back(pass.resources);
    }
}

void Scene::Impl::ensureForwardPass(Pass &pass) {
    if (!pass.pipeline) {
        pass = make("ForwardVS", "ForwardPS", &colorFormat, 1, true, true, false, quality.samples, true);
    }
    auto &arena = activeArena();
    ensureForwardPassFor(pass, arena.materials, arena.textures, active->bindings);
    if (shared.venue.loaded()) ensureForwardPassFor(pass, shared.venue.materials, shared.venue.textures, venueBindings);
    if (shared.robot.robot.loaded) ensureForwardPassFor(pass, shared.robot.materials, shared.robot.textures, robotBindings);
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

void Scene::Impl::ensureLightPassFor(const std::vector<Material> &srcMats,
                                     const std::vector<RefCntAutoPtr<ITexture>> &srcTex,
                                     MaterialBindings &mb) {
    if (!mb.forwardMaterials.empty() || srcMats.empty()) return;
    mb.forwardMaterials.reserve(srcMats.size());
    for (size_t i = 0; i < srcMats.size(); ++i) {
        const auto &m = srcMats[i];
        auto &cb = mb.materialBuffers[i];
        bind(light);
        bindSurface(light.resources, cb, m, srcTex);
        mb.forwardMaterials.push_back(light.resources);
    }
    if (gbuf[2] || meter) bindForwardInputsFor(mb);
}

void Scene::Impl::ensureLightPass() {
    if (!light.pipeline) {
        const auto fmt = activeSurfaceFormat();
        light = make("GeometryVS", "StudioPS", &fmt, 1, true, true, false, quality.samples, true);
    }
    auto &arena = activeArena();
    ensureLightPassFor(arena.materials, arena.textures, active->bindings);
    if (shared.venue.loaded()) ensureLightPassFor(shared.venue.materials, shared.venue.textures, venueBindings);
    if (shared.robot.robot.loaded) ensureLightPassFor(shared.robot.materials, shared.robot.textures, robotBindings);
}

void Scene::Impl::bindForwardInputsFor(MaterialBindings &mb) {
    ITexture *fallback = gbuf[1] ? gbuf[1].RawPtr() : meter.RawPtr();
    ITexture *depthTex = gbuf[2] ? gbuf[2].RawPtr() : meter.RawPtr();
    ITexture *aoTex = ssaoFiltered ? ssaoFiltered.RawPtr() : fallback;
    ITexture *shadowTex = activeShadowTexture();
    ITexture *reflTex = courtReflection ? courtReflection.RawPtr() : meter.RawPtr();
    for (auto &binding : mb.forwardMaterials) {
        setResource(binding, "Normals", srvOf(fallback));
        setResource(binding, "DepthZ", srvOf(depthTex));
        setResource(binding, "Environment", srvOf(shared.environment));
        setResource(binding, "Shadow", srvOf(shadowTex));
        setResource(binding, "CourtReflection", srvOf(reflTex));
        setResource(binding, "SsaoMap", srvOf(aoTex));
        bindRasterSignals(binding, fallback);
    }
}

void Scene::Impl::bindForwardInputs() {
    bindForwardInputsFor(active->bindings);
    bindForwardInputsFor(venueBindings);
    bindForwardInputsFor(robotBindings);
}

void Scene::Impl::rebindCourtReflection() {
    ITexture *reflTex = courtReflection ? courtReflection.RawPtr() : meter.RawPtr();
    auto update = [&](MaterialBindings &mb) {
        for (auto &b : mb.forwardMaterials) setResource(b, "CourtReflection", srvOf(reflTex));
        for (auto &slot : mb.tracedMaterials)
            for (auto &b : slot) setResource(b, "CourtReflection", srvOf(reflTex));
    };
    update(active->bindings);
    update(venueBindings);
    update(robotBindings);
    if (rasterDeferred.resources) setResource(rasterDeferred.resources, "CourtReflection", srvOf(reflTex));
    for (auto &d : deferred)
        if (d.resources) setResource(d.resources, "CourtReflection", srvOf(reflTex));
}

void Scene::Impl::prepareDeferred(Pass &lighting) {
    const auto format = TEX_FORMAT_RGBA16_FLOAT;
    ITexture *aoTex = ssaoFiltered ? ssaoFiltered.RawPtr() : gbuf[1].RawPtr();
    ITexture *shadowTex = activeShadowTexture();
    ITexture *reflTex = courtReflection ? courtReflection.RawPtr() : meter.RawPtr();
    lighting = make("FullVS", "DeferredPS", &format, 1, false, false);
    bind(lighting);
    for (unsigned index = 0; index < 5; ++index) setResource(lighting.resources, kGbufNames[index], srvOf(gbuf[index]));
    setResource(lighting.resources, "Environment", srvOf(shared.environment));
    setResource(lighting.resources, "Shadow", srvOf(shadowTex));
    setResource(lighting.resources, "CourtReflection", srvOf(reflTex));
    setResource(lighting.resources, "SsaoMap", srvOf(aoTex));
}

void Scene::Impl::ensureRasterDeferred() {
    if (!rasterDeferred.pipeline || !rasterDeferred.resources) {
        prepareDeferred(rasterDeferred);
        bindRasterSignals(rasterDeferred.resources, gbuf[1]);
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
        bindRaySignals(lighting.resources, signal, raw, guide[slot]);
    }
}

void Scene::Impl::ensureTracedMaterialsFor(const std::vector<Material> &srcMats,
                                           const std::vector<RefCntAutoPtr<ITexture>> &srcTex,
                                           MaterialBindings &mb) {
    if ((!mb.tracedMaterials[0].empty() && !mb.tracedMaterials[1].empty()) || srcMats.empty()) return;
    ITexture *shadowTex = activeShadowTexture();
    ITexture *reflTex = courtReflection ? courtReflection.RawPtr() : meter.RawPtr();
    for (unsigned slot = 0; slot < mb.tracedMaterials.size(); ++slot) {
        auto &bindings = mb.tracedMaterials[slot];
        bindings.clear();
        bindings.reserve(srcMats.size());
        const auto &signal = filtered[slot];
        for (size_t i = 0; i < srcMats.size(); ++i) {
            bind(light);
            auto &b = light.resources;
            bindSurface(b, mb.materialBuffers[i], srcMats[i], srcTex);
            setResource(b, "Normals", srvOf(gbuf[1]));
            setResource(b, "DepthZ", srvOf(gbuf[2]));
            setResource(b, "Environment", srvOf(shared.environment));
            setResource(b, "Shadow", srvOf(shadowTex));
            setResource(b, "CourtReflection", srvOf(reflTex));
            setResource(b, "SsaoMap", srvOf(ssaoFiltered ? ssaoFiltered.RawPtr() : gbuf[1].RawPtr()));
            bindRaySignals(b, signal, raw, guide[slot]);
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
    if (shared.venue.loaded()) ensureTracedMaterialsFor(shared.venue.materials, shared.venue.textures, venueBindings);
    if (shared.robot.robot.loaded) ensureTracedMaterialsFor(shared.robot.materials, shared.robot.textures, robotBindings);
}

void Scene::Impl::releaseLightingBindings() {
    venueBindings.releaseLighting();
    robotBindings.releaseLighting();
    for (auto &[_, entry] : arenaCache) entry->bindings.releaseLighting();
}

void Scene::selectVenue(const std::string &venueId) {
    const auto id = render::effectiveVenue(arenaId(), venueId);
    if (impl->shared.venue.id == id) return;
    impl->switchVenue(id);
    // The secondary view owns its own bindings but shares the geometry and HDR.
    resetHistory();
}

void Scene::Impl::switchVenue(std::string_view id) try {
    const auto root = active->path.parent_path().parent_path().parent_path();
    const auto files = render::venueFiles(root, id);
    VenueGpuAsset next;
    next.id = id;
    MaterialBindings bindings;
    if (!files.geometry.empty()) {
        next.load(dev, ctx, files.geometry);
        createMaterialConstantBuffers(next.materials, bindings);
        bindCoreMaterialsFor(next.materials, next.textures, bindings);
    }
    // Publish a single complete GLB/probe pair. The arena and robot BVHs are independent.
    auto probe = render::asset_io::loadImage(dev, ctx, files.environment, false, true);
    shared.environment = std::move(probe);
    shared.venue = std::move(next);
    venueBindings = std::move(bindings);
    releaseLightingBindings();
    rasterDeferred.resources.Release();
    for (auto &pass : deferred) pass.resources.Release();
    trace.resources.Release();
    render::logMsg(render::LogLevel::Info, "venue=", id, " tris=", shared.venue.venueTriangles,
                   " probe=", files.environment.u8string());
} catch (...) {
    // A failed asset or probe decode can leave earlier uploads queued on the context.
    ctx->Flush();
    throw;
}
