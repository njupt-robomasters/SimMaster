#include "scene_internal.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <stdexcept>

using namespace Diligent;
using namespace render::scene_detail;

namespace {
struct MirrorConstants {
    Vec plane, projection;
};

void uploadInstances(IRenderDevice *device, IDeviceContext *context, RefCntAutoPtr<IBuffer> &buffer,
                     const std::vector<MirrorInstance> &instances) {
    const size_t bytes = instances.size() * sizeof(MirrorInstance);
    const char *name = "Mirror instances";
    if (!buffer || buffer->GetDesc().Size < bytes) {
        BufferDesc desc{};
        desc.Name = name;
        desc.Size = (bytes + 4095) & ~size_t(4095);
        desc.Usage = USAGE_DYNAMIC;
        desc.BindFlags = BIND_VERTEX_BUFFER;
        desc.CPUAccessFlags = CPU_ACCESS_WRITE;
        buffer.Release();
        device->CreateBuffer(desc, nullptr, &buffer);
        if (!buffer) throw std::runtime_error(name);
    }
    void *dst = nullptr;
    context->MapBuffer(buffer, MAP_WRITE, MAP_FLAG_DISCARD, dst);
    if (!dst) throw std::runtime_error(name);
    std::memcpy(dst, instances.data(), bytes);
    context->UnmapBuffer(buffer, MAP_WRITE);
}

float dot3(const Vec &a, const Vec &b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
} // namespace

void Scene::Impl::allocateReflection() {
    TextureDesc desc{};
    desc.Name = "PVC planar reflection";
    desc.Type = RESOURCE_DIM_TEX_2D;
    desc.Width = (outWidth + 1) / 2;
    desc.Height = (outHeight + 1) / 2;
    desc.Format = TEX_FORMAT_RGBA16_FLOAT;
    desc.MipLevels = 0;
    desc.BindFlags = BIND_SHADER_RESOURCE | BIND_RENDER_TARGET;
    desc.MiscFlags = MISC_TEXTURE_FLAG_GENERATE_MIPS;
    courtReflection.Release();
    dev->CreateTexture(desc, nullptr, &courtReflection);
    if (!courtReflection) throw std::runtime_error("Cannot allocate PVC reflection target");
    mirrorDepth = texture("PVC reflection depth", desc.Width, desc.Height, TEX_FORMAT_D32_FLOAT, BIND_DEPTH_STENCIL);
}

void Scene::Impl::drawReflection(const Frame &f) {
    if (!courtReflection) {
        allocateReflection();
        rebindCourtReflection();
    }
    const auto &target = courtReflection->GetDesc();
    if (!mirror.pipeline) {
        mirror = make("MirrorVS", "MirrorPS", &target.Format, 1, true, true);
        BufferDesc desc{};
        desc.Name = "Mirror projection";
        desc.Size = sizeof(MirrorConstants);
        desc.BindFlags = BIND_UNIFORM_BUFFER;
        desc.Usage = USAGE_DYNAMIC;
        desc.CPUAccessFlags = CPU_ACCESS_WRITE;
        dev->CreateBuffer(desc, nullptr, &mirrorConstants);
        if (!mirrorConstants) throw std::runtime_error("Cannot allocate mirror constants");
        bind(mirror);
        setResource(mirror.resources, "EmissionMap", srvOf(shared.armorAtlas));
        setResource(mirror.resources, "Mirror", mirrorConstants, SHADER_TYPE_VERTEX);
    }
    const auto &arena = activeArena();
    auto &instances = mirrorInstancesCpu;
    auto &commands = mirrorCommandsCpu;
    const auto capacity = arena.draws.size() + shared.venue.draws.size() + frameRobotOpaqueDraws.size();
    if (instances.capacity() < capacity) instances.reserve(capacity);
    if (commands.capacity() < capacity) commands.reserve(capacity);

    auto *rtv = courtReflection->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET);
    auto *dsv = mirrorDepth->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
    ctx->SetRenderTargets(1, &rtv, dsv, kTransition);
    setViewport(target.Width, target.Height);
    const float background[] = {.065f, .08f, .105f, 0.f};
    ctx->ClearRenderTarget(rtv, background, kTransition);
    ctx->ClearDepthStencil(dsv, CLEAR_DEPTH_FLAG, 0.f, 0, kTransition);
    ctx->SetPipelineState(mirror.pipeline);
    const auto primaryPlanes = planes;
    const bool split = arena.courtPlanes[0] != arena.courtPlanes[1];
    for (unsigned side = 0; side < (split ? 2u : 1u); ++side) {
        const auto &n = arena.courtPlanes[side];
        const float eyeHeight = dot3(n, f.now.eye) + n[3];
        if (eyeHeight < .005f) continue;
        // Scale the oblique near plane to the farthest opposite frustum corner.
        const float span = -dot3(n, f.now.forward) + std::abs(dot3(n, f.now.right)) / f.lens[0] +
                           std::abs(dot3(n, f.now.up)) / f.lens[1] - eyeHeight / 100.f;
        if (span <= 0.f) continue;
        const MirrorConstants params{n, {1.f / span, split ? (side ? 1.f : -1.f) : 0.f, 0.f, 0.f}};
        void *dst = nullptr;
        ctx->MapBuffer(mirrorConstants, MAP_WRITE, MAP_FLAG_DISCARD, dst);
        if (!dst) throw std::runtime_error("Mirror constants upload failed");
        std::memcpy(dst, &params, sizeof params);
        ctx->UnmapBuffer(mirrorConstants, MAP_WRITE);
        planes = primaryPlanes;
        for (auto &p : planes) {
            const float offset = 2.f * dot3(p, n);
            for (unsigned i = 0; i < 4; ++i) p[i] -= offset * n[i];
        }
        planes[4] = n;
        if (split) {
            // Cull against the same eye/plane intersection as the pixel shader.
            // This suppresses duplicate draws on the other half of a split deck.
            const float zCenter = arena.arenaCenterZ;
            const float slope = (f.now.eye[2] - zCenter) - 2.f * eyeHeight * n[2];
            for (unsigned i = 0; i < 4; ++i)
                planes[5][i] = params.projection[1] * (slope * n[i] + (i == 2 ? eyeHeight : (i == 3 ? -zCenter * eyeHeight : 0.f)));
        }
        // Stream material and link data per instance. Primitive order stays
        // unchanged and each mesh uses one binding for the entire reflection.
        instances.clear();
        commands.clear();
        auto append = [&](const Primitive &part, const Material &mat, unsigned slot) {
            if (mat.factors[3] == 2.f || mat.alphaCutout) return;
            if (part.count > 90000 && mat.animation[1] == 0.f &&
                (part.count > 240000 || std::max(part.extent[0], part.extent[2]) < 1.f)) return;
            const auto &matrix = slot ? priorBoneTransforms[slot] : priorPropTransforms[unsigned(mat.animation[0])];
            if (outside(part, matrix)) return;
            commands.push_back({part.count, part.first});
            instances.push_back({slot, mat.base, mat.emission, mat.animation});
        };
        for (const auto &part : arena.draws) append(part, arena.materials[part.material], 0);
        const auto venueStart = static_cast<Uint32>(commands.size());
        for (const auto &part : shared.venue.draws) {
            if (part.venueLayers & hiddenVenueLayers) continue;
            auto material = shared.venue.materials[part.material];
            for (unsigned i = 0; i < 3; ++i) material.base[i] *= -material.factors[3];
            append(part, material, 0);
        }
        const auto robotStart = static_cast<Uint32>(commands.size());
        for (const auto &item : frameRobotOpaqueDraws)
            append(*item.primitive, shared.robot.materials[item.primitive->material], item.boneSlot);
        if (commands.empty()) continue;
        uploadInstances(dev, ctx, mirrorInstances, instances);
        ctx->CommitShaderResources(mirror.resources, kTransition);
        auto draw = [&](IBuffer *vertices, IBuffer *indices, Uint32 first, Uint32 end) {
            if (first == end) return;
            IBuffer *buffers[] = {vertices, mirrorInstances};
            Uint64 offsets[] = {0, 0};
            ctx->SetVertexBuffers(0, 2, buffers, offsets, kTransition);
            ctx->SetIndexBuffer(indices, 0, kTransition);
            for (auto i = first; i < end; ++i) {
                const auto &cmd = commands[i];
                DrawIndexedAttribs args{cmd.count, VT_UINT32, kDrawFlags | DRAW_FLAG_DYNAMIC_RESOURCE_BUFFERS_INTACT};
                args.FirstIndexLocation = cmd.first;
                args.FirstInstanceLocation = i;
                ctx->DrawIndexed(args);
            }
        };
        draw(arena.vertices, arena.indices, 0, venueStart);
        draw(shared.venue.vertices, shared.venue.indices, venueStart, robotStart);
        draw(shared.robot.vertices, shared.robot.indices, robotStart, static_cast<Uint32>(commands.size()));
    }
    planes = primaryPlanes;
    ctx->SetRenderTargets(0, nullptr, nullptr, kTransition);
    ctx->GenerateMips(srvOf(courtReflection));
}
