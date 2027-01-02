#include "gltf_scene.hpp"
#include "file_io.hpp"
#include "json.hpp"
#include "logger.hpp"
#include "shader_cache.hpp"
#include <algorithm>
#include <cmath>
#include <stdexcept>

namespace render::asset_io {
namespace {
const json::Value &field(const json::Value &object, const char *name) {
    const auto *value = object.find(name);
    if (!value) throw std::runtime_error(std::string("Missing floor attribute: ") + name);
    return *value;
}

struct Patch {
    Material material;
    std::vector<Vertex> vertices;
    FloorPrintPatchBounds bounds;
};

Patch readPatch(const json::Value &item, const Material &base, float scale, const TextureDesc &atlas) {
    const auto &plane = field(item, "plane").asArray();
    const auto &offset = field(item, "offset").asArray();
    const auto &points = field(item, "vertices").asArray();
    if (plane.size() != 3 || offset.size() != 2 || points.empty() || points.size() % 3)
        throw std::runtime_error("Invalid deck patch");
    const float nx = float(plane[0].asDouble()), nz = float(plane[1].asDouble());
    const float length = std::hypot(nx, 1.f, nz);
    Patch patch{base, {}, {}};
    // The ground is non-emissive. Store the chart transform in its unused emission constants
    // so raster and secondary hit shaders use the same per-plane mapping.
    patch.material.animation[2] = -1.f;
    patch.material.emission = {scale / atlas.Width, scale / atlas.Height,
                               float(offset[0].asDouble()) / atlas.Width, float(offset[1].asDouble()) / atlas.Height};
    patch.bounds = floorPatchBounds(plane, points);
    for (const auto &xz : patch.bounds.vertices) {
        const float x = xz[0], z = xz[1];
        const float y = float(plane[2].asDouble() - plane[0].asDouble() * x - plane[1].asDouble() * z);
        patch.vertices.push_back({{x, y, z}, {nx / length, 1.f / length, nz / length}, {x * 1.4f, z * 1.4f}});
    }
    return patch;
}

} // namespace

bool FloorPrintReplacement::shouldRemoveFace(unsigned materialIndex, size_t faceIndex,
                                             const float a[3], const float b[3], const float c[3]) const {
    if (exactIndexMatch) {
        const auto it = faceMask.find(materialIndex);
        return it != faceMask.end() && faceIndex < it->second.size() && it->second[faceIndex];
    }
    if (!geometricMaterials.count(materialIndex)) return false;
    if (materialIndex == whiteMarkingsMaterial) return true;

    return overlapsFloorPrint(patches, a, b, c);
}

FloorPrintReplacement buildFloorPrint(ArenaAsset &arena, IRenderDevice *device, IDeviceContext *context,
                                      const fs::path &path, const void *bytes, size_t size,
                                      std::vector<Vertex> &vertices, std::vector<Uint32> &indices,
                                      const std::map<std::string, unsigned> &surfaces, bool trace) {
    const auto root = path.parent_path();
    const auto manifest = root / "floor-print.json";
    if (!fs::is_regular_file(manifest)) return {};
    FloorPrintReplacement replaced;
    std::vector<Patch> patches;
    RefCntAutoPtr<ITexture> texture;
    try {
        const auto data = readBinary(manifest);
        const auto doc = json::parse(std::string(data.begin(), data.end()));
        if (field(doc, "version").asInt() != 1)
            throw std::runtime_error("Unsupported floor print version");
        replaced.exactIndexMatch = (field(doc, "field").asString() == ShaderPsoCache::sha256Hex(bytes, size));
        for (const auto &[name, ranges] : field(doc, "remove").asObject()) {
            const unsigned matIndex = surfaces.at(name);
            if (replaced.exactIndexMatch) {
                auto &skip = replaced.faceMask[matIndex];
                for (const auto &range : ranges.asArray()) {
                    const int first = range.asArray().at(0).asInt(), count = range.asArray().at(1).asInt();
                    if (first < 0 || count < 1 || size_t(first) + size_t(count) > size / 6 || size_t(first) < skip.size())
                        throw std::runtime_error("Invalid deck face range");
                    skip.resize(first, false);
                    skip.resize(size_t(first) + count, true);
                }
            } else {
                replaced.geometricMaterials.insert(matIndex);
                if (name == "Floor markings white") replaced.whiteMarkingsMaterial = matIndex;
            }
        }
        const auto image = root / "floor-print.png";
        const auto png = readBinary(image);
        if (field(doc, "atlas").asString() != ShaderPsoCache::sha256Hex(png.data(), png.size()))
            throw std::runtime_error("Floor print and atlas differ");
        texture = loadImage(device, context, image, false);
        const float scale = float(field(doc, "pixelsPerMetre").asDouble());
        for (const auto &item : field(doc, "patches").asArray()) {
            const auto index = surfaces.at(field(item, "material").asString());
            patches.push_back(readPatch(item, arena.materials.at(index), scale, texture->GetDesc()));
        }
        if (patches.empty() || (replaced.exactIndexMatch ? replaced.faceMask.empty() : replaced.geometricMaterials.empty()))
            throw std::runtime_error("Empty deck patch set");
    } catch (const std::exception &ex) {
        logMsg(LogLevel::Warn, "Using original field geometry for ", manifest.u8string(), ": ", ex.what());
        return {};
    }
    arena.floorPrintMap = int(arena.textures.size());
    arena.textures.push_back(texture);
    auto &ray = arena.rayMeshes[StaticGeometryGroup];
    if (!replaced.exactIndexMatch) replaced.patches.reserve(patches.size());
    for (auto &patch : patches) {
        if (!replaced.exactIndexMatch) replaced.patches.push_back(std::move(patch.bounds));
        const auto firstVertex = Uint32(vertices.size());
        Primitive draw{Uint32(indices.size()), Uint32(patch.vertices.size()), Uint32(arena.materials.size())};
        patch.material.maps[3] = arena.floorPrintMap;
        arena.materials.push_back(patch.material);
        for (const auto &v : patch.vertices) {
            const auto index = Uint32(vertices.size());
            vertices.push_back(v);
            indices.push_back(index);
            if (trace) {
                ray.indices.push_back(index);
                if (ray.indices.size() % 3 == 0) ray.surfaces.push_back({{v.normal[0], v.normal[1], v.normal[2]}, draw.material});
            }
        }
        fitPrimitiveBounds(draw, vertices, firstVertex);
        arena.draws.push_back(draw);
        arena.shadowDraws.push_back(draw);
    }
    logMsg(LogLevel::Info, "Field print patches=", patches.size(), " atlas=", texture->GetDesc().Width, "x", texture->GetDesc().Height,
           " mode=", replaced.exactIndexMatch ? "index" : "geometric");
    return replaced;
}
} // namespace render::asset_io
