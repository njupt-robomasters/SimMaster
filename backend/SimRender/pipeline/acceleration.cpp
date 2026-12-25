#include "acceleration.hpp"
#include "logger.hpp"
#include <algorithm>
#include <cstring>
#include <stdexcept>
using namespace Diligent;

namespace {
constexpr auto transition = RESOURCE_STATE_TRANSITION_MODE_TRANSITION;

// Upper 3 bits select a robot in Frame, lower 21 address blocks of 32 triangles.
// Keep the full 2^26-surface range and stable TLAS IDs when health or LEDs change.
constexpr unsigned SurfaceBits = 21;
constexpr size_t SurfaceBlockSize = 32;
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
    simrender::logMsg(simrender::LogLevel::Info, "shared_ray_blas venue=", (venueBlas ? 1 : 0),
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

    robotNodeToBlas = sharedAccel.robotNodeToBlas;
    robotBlasCount = static_cast<unsigned>(sharedAccel.robotBottom.size());
    const size_t maxTotalInstances = PropTransformCount + 2 + MaxDynamicRobots * robotBlasCount;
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

    // Reuse resident robot bone BLASes across MaxDynamicRobots slots!
    if (robotBlasCount > 0) {
        const unsigned robotMatOffset = static_cast<unsigned>(palette.size());
        palette.insert(palette.end(), sharedAccel.robotPalette.begin(), sharedAccel.robotPalette.end());
        const Uint32 robotHitsBase = surfaceBlock(hits);
        if (hits.size() + sharedAccel.robotHits.size() > (1u << SurfaceBits) * SurfaceBlockSize)
            throw std::runtime_error("Robot ray surface table overflow");
        hits.reserve(hits.size() + sharedAccel.robotHits.size());
        for (const auto &h : sharedAccel.robotHits) hits.push_back({h.normal, h.material + robotMatOffset});

        for (unsigned r = 0; r < MaxDynamicRobots; ++r) {
            for (unsigned bi = 0; bi < robotBlasCount; ++bi) {
                instanceNames.emplace_back("robot_" + std::to_string(r) + "_b" + std::to_string(bi));
                TLASBuildInstanceData inst{};
                inst.InstanceName = instanceNames.back().c_str();
                inst.pBLAS = sharedAccel.robotBottom[bi];
                inst.CustomId = (robotHitsBase + sharedAccel.robotBlasLocalSurfaceOffset[bi]) | (r << SurfaceBits);
                inst.Mask = 0;
                instances.push_back(inst);
            }
        }
    }

    if (!inputs.empty()) ctx->WaitForIdle();
    if (hits.empty()) hits.push_back(HitSurface{{0.f, 1.f, 0.f}, 0u});
    surfaces = buffer(d, "Hit normals and material IDs", hits.size() * sizeof(HitSurface),
                      BIND_SHADER_RESOURCE, hits.data(), sizeof(HitSurface));
    if (palette.empty()) palette.push_back({});
    materials = buffer(d, "Hit material palette", palette.size() * 48, BIND_SHADER_RESOURCE, palette.data(), 48);

    TopLevelASDesc desc{};
    desc.Name = "Venue instances";
    desc.MaxInstanceCount = std::max<Uint32>(1u, static_cast<Uint32>(instances.size()));
    desc.Flags = RAYTRACING_BUILD_AS_ALLOW_UPDATE | RAYTRACING_BUILD_AS_PREFER_FAST_TRACE;
    d->CreateTLAS(desc, &top);
    if (!top)
        throw std::runtime_error("TLAS allocation failed");
    auto sizes = top->GetScratchBufferSizes();
    scratch = buffer(d, "TLAS scratch", std::max(sizes.Build, sizes.Update), BIND_RAY_TRACING);
    instanceBuffer = buffer(d, "Instance transforms",
                            std::max<size_t>(1, instances.size()) * TLAS_INSTANCE_DATA_SIZE, BIND_RAY_TRACING);
    simrender::logMsg(simrender::LogLevel::Info, "arena_accel=", arena.arenaId,
                      " ray_blas_props=", propInstanceCount,
                      " ray_blas_robot=", robotBlasCount,
                      " tlas_slots=", instances.size(),
                      " opaque_triangles=", hits.size(), " shader_model=cs_6_5");
}

void Acceleration::refit(IDeviceContext *ctx,
                         const std::array<InstanceMatrix, PropTransformCount> &transforms, bool stadium,
                         const std::vector<RobotBlasInstance> &robotInstances) {
    if (instances.empty()) return;
    auto visibility = [&](unsigned group) -> Uint8 {
        if (group == VenueGroup && !stadium) return 0;
        return 0xff;
    };
    bool unchanged = built;
    bool maskChanged = !built;

    for (unsigned i = 0; i < propInstanceCount; ++i) {
        const unsigned group = groups[i];
        const Uint8 mask = visibility(group);
        if (instances[i].Mask != mask) {
            maskChanged = true;
            unchanged = false;
            instances[i].Mask = mask;
        }
        if (std::memcmp(transforms[group].data, instances[i].Transform.data, sizeof(transforms[group].data)) != 0) {
            unchanged = false;
            instances[i].Transform = transforms[group];
        }
    }

    const size_t bonesPerRobot = robotBlasCount;
    if (bonesPerRobot > 0) {
        const size_t robotSlotCount = MaxDynamicRobots * bonesPerRobot;
        std::vector<Uint8> nextMask(robotSlotCount, 0);
        std::vector<InstanceMatrix> nextTransform(robotSlotCount);
        for (size_t s = 0; s < robotSlotCount; ++s) {
            nextTransform[s].data[0][0] = nextTransform[s].data[1][1] = nextTransform[s].data[2][2] = 1.f;
        }

        for (const auto &ri : robotInstances) {
            if (ri.nodeIndex >= robotNodeToBlas.size()) continue;
            const unsigned blasIdx = robotNodeToBlas[ri.nodeIndex];
            if (blasIdx == ~0u || blasIdx >= bonesPerRobot) continue;
            if (ri.robotIndex >= MaxDynamicRobots) continue;
            const size_t s = size_t(ri.robotIndex) * bonesPerRobot + blasIdx;
            nextMask[s] = ri.visible ? 0xff : 0;
            nextTransform[s] = ri.transform;
        }

        for (size_t s = 0; s < robotSlotCount; ++s) {
            auto &inst = instances[propInstanceCount + s];
            if (inst.Mask != nextMask[s]) {
                maskChanged = true;
                unchanged = false;
                inst.Mask = nextMask[s];
            }
            if (std::memcmp(inst.Transform.data, nextTransform[s].data, sizeof(inst.Transform.data)) != 0) {
                unchanged = false;
                inst.Transform = nextTransform[s];
            }
        }
    }

    if (unchanged) return;
    BuildTLASAttribs build{};
    build.pTLAS = top;
    build.pInstances = instances.data();
    build.InstanceCount = static_cast<Uint32>(instances.size());
    build.BindingMode = HIT_GROUP_BINDING_MODE_PER_TLAS;
    build.pInstanceBuffer = instanceBuffer;
    build.pScratchBuffer = scratch;
    build.Update = built && !maskChanged;
    build.TLASTransitionMode = build.BLASTransitionMode = build.ScratchBufferTransitionMode =
        build.InstanceBufferTransitionMode = transition;
    ctx->BuildTLAS(build);
    built = true;
}
