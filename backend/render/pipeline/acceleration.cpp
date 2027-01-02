#include "acceleration.hpp"
#include "logger.hpp"
#include <algorithm>
#include <cstring>
#include <stdexcept>
using namespace Diligent;

namespace {
constexpr auto transition = RESOURCE_STATE_TRANSITION_MODE_TRANSITION;

// Upper 6 bits select a robot in Frame (up to 64), lower 18 address blocks of 64 triangles (16M max).
// Keep stable TLAS IDs when health or LEDs change.
constexpr unsigned SurfaceBits = 18;
constexpr size_t SurfaceBlockSize = 64;
static_assert(MaxDynamicRobots <= (1u << (24 - SurfaceBits)));
Uint32 surfaceBlock(std::vector<HitSurface> &hits) {
    const auto next = (hits.size() + SurfaceBlockSize - 1) / SurfaceBlockSize;
    if (next >= (1u << SurfaceBits)) throw std::runtime_error("Ray surface table overflow");
    hits.resize(next * SurfaceBlockSize);
    return static_cast<Uint32>(next);
}

RefCntAutoPtr<IBuffer> buffer(IRenderDevice *d, const char *name, Uint64 size, BIND_FLAGS flags,
                              const void *data = nullptr, unsigned stride = 0) {
    BufferDesc desc{};
    desc.Name = name;
    desc.Size = std::max<Uint64>(size, stride ? Uint64(stride) : 16ull);
    desc.BindFlags = flags;
    desc.Usage = data ? USAGE_IMMUTABLE : USAGE_DEFAULT;
    if (stride) {
        desc.Mode = BUFFER_MODE_STRUCTURED;
        desc.ElementByteStride = stride;
    }
    BufferData src{data, size};
    RefCntAutoPtr<IBuffer> result;
    d->CreateBuffer(desc, data ? &src : nullptr, &result);
    if (!result)
        throw std::runtime_error(name);
    return result;
}

void buildMeshBlas(IRenderDevice *d, IDeviceContext *ctx, const char *label,
                   IBuffer *vertexBuf, unsigned vertexCount, const RayMesh &mesh,
                   RefCntAutoPtr<IBottomLevelAS> &outBlas,
                   std::vector<RefCntAutoPtr<IBuffer>> &inputs,
                   std::vector<RefCntAutoPtr<IBuffer>> &buildScratch) {
    if (mesh.indices.size() % 3 || mesh.indices.size() / 3 != mesh.surfaces.size())
        throw std::runtime_error(std::string("Invalid BLAS triangle data: ") + label);
    BLASTriangleDesc geometry{};
    geometry.GeometryName = label;
    geometry.MaxVertexCount = vertexCount;
    geometry.VertexValueType = VT_FLOAT32;
    geometry.VertexComponentCount = 3;
    geometry.IndexType = VT_UINT32;
    geometry.MaxPrimitiveCount = static_cast<Uint32>(mesh.surfaces.size());
    BottomLevelASDesc desc{};
    desc.Name = label;
    desc.pTriangles = &geometry;
    desc.TriangleCount = 1;
    desc.Flags = RAYTRACING_BUILD_AS_PREFER_FAST_TRACE;
    d->CreateBLAS(desc, &outBlas);
    if (!outBlas)
        throw std::runtime_error(std::string("BLAS allocation failed: ") + label);
    auto indices = buffer(d, "Ray indices", mesh.indices.size() * 4, BIND_RAY_TRACING, mesh.indices.data());
    auto temp = buffer(d, "BLAS scratch", outBlas->GetScratchBufferSizes().Build, BIND_RAY_TRACING);
    inputs.push_back(indices);
    buildScratch.push_back(temp);
    BLASBuildTriangleData tri{};
    tri.GeometryName = label;
    tri.pVertexBuffer = vertexBuf;
    tri.VertexStride = 32;
    tri.VertexCount = vertexCount;
    tri.VertexValueType = VT_FLOAT32;
    tri.VertexComponentCount = 3;
    tri.pIndexBuffer = indices;
    tri.IndexType = VT_UINT32;
    tri.PrimitiveCount = geometry.MaxPrimitiveCount;
    tri.Flags = RAYTRACING_GEOMETRY_FLAG_OPAQUE;
    BuildBLASAttribs build{};
    build.pBLAS = outBlas;
    build.pTriangleData = &tri;
    build.TriangleDataCount = 1;
    build.pScratchBuffer = temp;
    build.BLASTransitionMode = build.GeometryTransitionMode = build.ScratchBufferTransitionMode = transition;
    ctx->BuildBLAS(build);
}

std::vector<std::array<float, 12>> packPalette(const std::vector<Material> &mats) {
    std::vector<std::array<float, 12>> out;
    out.reserve(mats.size());
    for (const auto &m : mats) {
        out.push_back({m.base[0], m.base[1], m.base[2], m.factors[1], m.emission[0], m.emission[1],
                       m.emission[2], m.emission[3], m.animation[0], m.animation[1], m.animation[2], m.animation[3]});
    }
    return out;
}

} // namespace

void SharedAcceleration::ensureBuilt(IRenderDevice *d, IDeviceContext *ctx, SharedRenderAssets &shared) {
    if (built) return;
    std::vector<RefCntAutoPtr<IBuffer>> inputs, buildScratch;

    if (shared.venue.loaded) {
        venuePalette = packPalette(shared.venue.materials);
        if (!shared.venue.venueRayMesh.indices.empty()) {
            buildMeshBlas(d, ctx, "Resident Stadium", shared.venue.vertices, shared.venue.vertexCount,
                          shared.venue.venueRayMesh, venueBlas, inputs, buildScratch);
            venueHits = shared.venue.venueRayMesh.surfaces;
            shared.venue.venueRayMesh = {};
        }
    }

    robotNodeToBlas.assign(shared.robot.robot.nodes.size(), ~0u);
    if (shared.robot.robot.loaded) {
        robotPalette = packPalette(shared.robot.materials);
        for (size_t ni = 0; ni < shared.robot.robot.nodes.size(); ++ni) {
            auto &rnode = shared.robot.robot.nodes[ni];
            if (rnode.rayMesh.indices.empty()) continue;
            const unsigned bi = static_cast<unsigned>(robotBottom.size());
            robotNodeToBlas[ni] = bi;
            RefCntAutoPtr<IBottomLevelAS> blas;
            buildMeshBlas(d, ctx, rnode.name.c_str(), shared.robot.vertices, shared.robot.vertexCount,
                          rnode.rayMesh, blas, inputs, buildScratch);
            robotBottom.push_back(std::move(blas));
            robotBlasLocalSurfaceOffset.push_back(surfaceBlock(robotHits));
            robotHits.insert(robotHits.end(), rnode.rayMesh.surfaces.begin(), rnode.rayMesh.surfaces.end());
            rnode.rayMesh = {};
        }
    }

    if (!inputs.empty()) ctx->WaitForIdle();
    built = true;
    render::logMsg(render::LogLevel::Info, "shared_ray_blas venue=", (venueBlas ? 1 : 0),
                      " robot_bones=", robotBottom.size());
}

Acceleration::Acceleration(IRenderDevice *d, IDeviceContext *ctx, const ArenaAsset &arena,
                           const SharedAcceleration &sharedAccel) {
    constexpr const char *names[] = {"Static arena", "Energy rotor",
                                     "Red base left", "Red base center", "Red base right",
                                     "Blue base left", "Blue base center", "Blue base right",
                                     "Red outpost", "Blue outpost", "Red shoulder", "Red elbow", "Red core",
                                     "Blue shoulder", "Blue elbow", "Blue core",
                                     "Red socket", "Blue socket", "Red wrist", "Blue wrist",
                                     "Red door", "Blue door", "Red crown", "Blue crown", "Red vehicle", "Blue vehicle", "Stadium",
                                     "Red fixed outpost", "Blue fixed outpost", "Red turn", "Blue turn", "Red yaw", "Blue yaw",
                                     "Red lift", "Blue lift", "Red P", "Blue P",
                                     "Red base link 1", "Red base link 2", "Red base link 3",
                                     "Red base link 4", "Red base link 5", "Red base link 6",
                                     "Blue base link 1", "Blue base link 2", "Blue base link 3",
                                     "Blue base link 4", "Blue base link 5", "Blue base link 6"};
    static_assert(std::size(names) == PropTransformCount);

    std::vector<HitSurface> hits;
    std::vector<RefCntAutoPtr<IBuffer>> inputs, buildScratch;
    std::vector<std::array<float, 12>> palette = packPalette(arena.materials);

    robotBottom = sharedAccel.robotBottom;
    robotNodeToBlas = sharedAccel.robotNodeToBlas;
    robotBlasLocalSurfaceOffset = sharedAccel.robotBlasLocalSurfaceOffset;
    robotBlasCount = static_cast<unsigned>(sharedAccel.robotBottom.size());
    const size_t maxRobotSlots = robotBlasCount > 0 ? size_t(MaxDynamicRobots) * MaxRobotBonesPerRobot : 0;
    const size_t maxTotalInstances = PropTransformCount + 2 + maxRobotSlots;
    instanceNames.reserve(maxTotalInstances);
    instances.reserve(maxTotalInstances);

    for (unsigned i = 0; i < bottom.size(); ++i) {
        if (i == VenueGroup) continue;
        const auto &mesh = arena.rayMeshes[i];
        if (mesh.indices.empty()) continue;
        buildMeshBlas(d, ctx, names[i], arena.vertices, arena.vertexCount, mesh, bottom[i], inputs, buildScratch);
        const Uint32 surfOffset = surfaceBlock(hits);
        hits.insert(hits.end(), mesh.surfaces.begin(), mesh.surfaces.end());
        instanceNames.emplace_back(names[i]);
        TLASBuildInstanceData instance{};
        instance.InstanceName = instanceNames.back().c_str();
        instance.pBLAS = bottom[i];
        instance.CustomId = surfOffset;
        instances.push_back(instance);
        groups.push_back(i);
    }

    if (arena.hasVenue && sharedAccel.venueBlas) {
        const unsigned venueMatOffset = static_cast<unsigned>(palette.size());
        palette.insert(palette.end(), sharedAccel.venuePalette.begin(), sharedAccel.venuePalette.end());

        const Uint32 surfOffset = surfaceBlock(hits);
        hits.reserve(hits.size() + sharedAccel.venueHits.size());
        for (const auto &h : sharedAccel.venueHits) hits.push_back({h.normal, h.material + venueMatOffset});
        instanceNames.emplace_back("Stadium");
        TLASBuildInstanceData instance{};
        instance.InstanceName = instanceNames.back().c_str();
        instance.pBLAS = sharedAccel.venueBlas;
        instance.CustomId = surfOffset;
        instances.push_back(instance);
        groups.push_back(VenueGroup);
    }
    propInstanceCount = static_cast<unsigned>(instances.size());

    // Upload shared robot hit surfaces once; dynamic robot instances are packed per active robot in refit().
    if (robotBlasCount > 0) {
        const unsigned robotMatOffset = static_cast<unsigned>(palette.size());
        palette.insert(palette.end(), sharedAccel.robotPalette.begin(), sharedAccel.robotPalette.end());
        robotHitsBase = surfaceBlock(hits);
        if (hits.size() + sharedAccel.robotHits.size() > (1u << SurfaceBits) * SurfaceBlockSize)
            throw std::runtime_error("Robot ray surface table overflow");
        hits.reserve(hits.size() + sharedAccel.robotHits.size());
        for (const auto &h : sharedAccel.robotHits) hits.push_back({h.normal, h.material + robotMatOffset});
        // Pre-allocate stable name strings so TLASBuildInstanceData::InstanceName pointers never invalidate.
        for (size_t s = 0; s < maxRobotSlots; ++s)
            instanceNames.emplace_back("robot_slot_" + std::to_string(s));
    }

    if (!inputs.empty()) ctx->WaitForIdle();
    if (hits.empty()) hits.push_back(HitSurface{{0.f, 1.f, 0.f}, 0u});
    surfaces = buffer(d, "Hit normals and material IDs", hits.size() * sizeof(HitSurface),
                      BIND_SHADER_RESOURCE, hits.data(), sizeof(HitSurface));
    if (palette.empty()) palette.push_back({});
    materials = buffer(d, "Hit material palette", palette.size() * 48, BIND_SHADER_RESOURCE, palette.data(), 48);

    maxInstanceCount = std::max<Uint32>(1u, static_cast<Uint32>(propInstanceCount + maxRobotSlots));
    TopLevelASDesc desc{};
    desc.Name = "Venue instances";
    desc.MaxInstanceCount = maxInstanceCount;
    desc.Flags = RAYTRACING_BUILD_AS_ALLOW_UPDATE | RAYTRACING_BUILD_AS_PREFER_FAST_TRACE;
    d->CreateTLAS(desc, &top);
    if (!top)
        throw std::runtime_error("TLAS allocation failed");
    auto sizes = top->GetScratchBufferSizes();
    scratch = buffer(d, "TLAS scratch", std::max(sizes.Build, sizes.Update), BIND_RAY_TRACING);
    instanceBuffer = buffer(d, "Instance transforms",
                            size_t(maxInstanceCount) * TLAS_INSTANCE_DATA_SIZE, BIND_RAY_TRACING);
    render::logMsg(render::LogLevel::Info, "arena_accel=", arena.arenaId,
                      " ray_blas_props=", propInstanceCount,
                      " ray_blas_robot=", robotBlasCount,
                      " tlas_capacity=", maxInstanceCount,
                      " opaque_triangles=", hits.size(), " shader_model=cs_6_5");
}

void Acceleration::refit(IDeviceContext *ctx,
                         const std::array<InstanceMatrix, PropTransformCount> &transforms, bool stadium,
                         const std::vector<RobotBlasInstance> &robotInstances) {
    if (propInstanceCount == 0 && robotInstances.empty()) return;
    auto visibility = [&](unsigned group) -> Uint8 {
        if (group == VenueGroup && !stadium) return 0;
        return 0x01;
    };
    bool unchanged = built;
    bool topologyChanged = !built;

    for (unsigned i = 0; i < propInstanceCount; ++i) {
        const unsigned group = groups[i];
        const Uint8 mask = visibility(group);
        if (instances[i].Mask != mask) {
            topologyChanged = true;
            unchanged = false;
            instances[i].Mask = mask;
        }
        if (std::memcmp(transforms[group].data, instances[i].Transform.data, sizeof(transforms[group].data)) != 0) {
            unchanged = false;
            instances[i].Transform = transforms[group];
        }
    }

    size_t writeIdx = propInstanceCount;
    if (robotBlasCount > 0) {
        for (const auto &ri : robotInstances) {
            if (ri.nodeIndex >= robotNodeToBlas.size() || ri.robotIndex >= MaxDynamicRobots) continue;
            const unsigned blasIdx = robotNodeToBlas[ri.nodeIndex];
            if (blasIdx == ~0u || blasIdx >= robotBlasCount) continue;
            if (writeIdx >= maxInstanceCount) break;
            IBottomLevelAS *blas = robotBottom[blasIdx];
            const Uint32 customId = (robotHitsBase + robotBlasLocalSurfaceOffset[blasIdx]) | (ri.robotIndex << SurfaceBits);
            const Uint8 mask = ri.mask;
            if (writeIdx >= instances.size()) {
                topologyChanged = true;
                unchanged = false;
                TLASBuildInstanceData inst{};
                inst.InstanceName = instanceNames[writeIdx].c_str();
                inst.pBLAS = blas;
                inst.CustomId = customId;
                inst.Mask = mask;
                inst.Transform = ri.transform;
                instances.push_back(inst);
            } else {
                auto &inst = instances[writeIdx];
                if (inst.pBLAS != blas || inst.CustomId != customId || inst.Mask != mask) {
                    topologyChanged = true;
                    unchanged = false;
                    inst.pBLAS = blas;
                    inst.CustomId = customId;
                    inst.Mask = mask;
                }
                if (std::memcmp(inst.Transform.data, ri.transform.data, sizeof(ri.transform.data)) != 0) {
                    unchanged = false;
                    inst.Transform = ri.transform;
                }
            }
            ++writeIdx;
        }
    }
    if (instances.size() != writeIdx) {
        instances.resize(writeIdx);
        topologyChanged = true;
        unchanged = false;
    }

    if (unchanged || instances.empty()) return;
    BuildTLASAttribs build{};
    build.pTLAS = top;
    build.pInstances = instances.data();
    build.InstanceCount = static_cast<Uint32>(instances.size());
    build.BindingMode = HIT_GROUP_BINDING_MODE_PER_TLAS;
    build.pInstanceBuffer = instanceBuffer;
    build.pScratchBuffer = scratch;
    build.Update = built && !topologyChanged;
    build.TLASTransitionMode = build.BLASTransitionMode = build.ScratchBufferTransitionMode =
        build.InstanceBufferTransitionMode = transition;
    ctx->BuildTLAS(build);
    built = true;
}
