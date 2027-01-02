#include "scene_internal.hpp"

using namespace Diligent;

// The two views are recorded serially on the same immediate context. Dynamic
// uploads use MAP_DISCARD. Keep textures, temporal state and view-sized bindings
// private, while sharing geometry, BVHs, shaders, compute PSOs and view-independent shadow maps.
Scene::Impl::Impl(Impl &source)
    : dev(source.dev), ctx(source.ctx), colorFormat(source.colorFormat), parent(&source),
      shaderCache(source.shaderCache),
      shared(source.shared), keepHeavyArenaCached(source.keepHeavyArenaCached), accel(source.accel), rt(source.rt),
      surfaceNoise(source.surfaceNoise), quality(source.quality), shadowSize(source.shadowSize),
      fullResRt(source.fullResRt), forwardFormat(source.forwardFormat), frame(source.frame),
      boneBuffer(source.boneBuffer), instanceSlotBuffer(source.instanceSlotBuffer),
      projectileBuffer(source.projectileBuffer), restingBuffer(source.restingBuffer),
      frameBoneSlots(MaxBoneSlots), priorBoneTransforms(MaxBoneSlots, render::scene_detail::identityMatrix()),
      shaders(source.shaders), pipelines(source.pipelines) {
    auto entry = std::make_unique<ArenaCacheEntry>();
    entry->asset = source.active->asset;
    entry->acceleration = source.active->acceleration;
    entry->arenaId = source.active->arenaId;
    entry->activeEmitters = source.active->activeEmitters;
    entry->activeLightCells = source.active->activeLightCells;
    active = entry.get();
    arenaCache.emplace(active->arenaId, std::move(entry));
    auto share = [](MaterialBindings &dst, const MaterialBindings &src) {
        dst.materialBuffers = src.materialBuffers;
        dst.materials = src.materials;
        dst.rtMaterials = src.rtMaterials;
    };
    share(active->bindings, source.active->bindings);
    share(venueBindings, source.venueBindings);
    share(robotBindings, source.robotBindings);
    geometry.pipeline = source.geometry.pipeline;
    geometryRt.pipeline = source.geometryRt.pipeline;
    transparent.pipeline = source.transparent.pipeline;
    trace.pipeline = source.trace.pipeline;
    compactLights.pipeline = source.compactLights.pipeline;
    for (unsigned i = 0; i < filters.size(); ++i) filters[i].pipeline = source.filters[i].pipeline;
    meter = texture("Exposure meter", 1, 1, TEX_FORMAT_RGBA16_FLOAT, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
    // Standard arenas share the top-down shadow map with the primary view (saves up to 128 MB VRAM).
    // Only lab_flat centers shadows on the camera and lazily allocates a private shadow map if needed.
}
