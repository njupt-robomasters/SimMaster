#include "asset_io.hpp"
#include "file_io.hpp"
#include "json.hpp"
#include "logger.hpp"
#include "shader_cache.hpp"
#include <algorithm>
#include <cmath>
#include <limits>
#include <stdexcept>

namespace simrender::asset_io {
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
    const float pd = float(plane[2].asDouble());
    const float length = std::hypot(nx, 1.f, nz);
    Patch patch{base, {}, {}};
    // The ground is non-emissive. Store the chart transform in its unused emission constants
    // so raster and secondary hit shaders use the same per-plane mapping.
    patch.material.animation[2] = -1.f;
    patch.material.emission = {scale / atlas.Width, scale / atlas.Height,
                               float(offset[0].asDouble()) / atlas.Width, float(offset[1].asDouble()) / atlas.Height};
    patch.bounds.px = nx;
    patch.bounds.pz = nz;
    patch.bounds.pd = pd;
    patch.bounds.minX = std::numeric_limits<float>::max();
    patch.bounds.maxX = std::numeric_limits<float>::lowest();
    patch.bounds.minZ = std::numeric_limits<float>::max();
    patch.bounds.maxZ = std::numeric_limits<float>::lowest();
    patch.bounds.vertices.reserve(points.size());
    for (const auto &point : points) {
        const auto &xz = point.asArray();
        if (xz.size() != 2) throw std::runtime_error("Invalid deck coordinate");
        const float x = float(xz[0].asDouble()), z = float(xz[1].asDouble());
        const float y = float(plane[2].asDouble() - plane[0].asDouble() * x - plane[1].asDouble() * z);
        patch.vertices.push_back({{x, y, z}, {nx / length, 1.f / length, nz / length}, {x * 1.4f, z * 1.4f}});
        patch.bounds.minX = std::min(patch.bounds.minX, x);
        patch.bounds.maxX = std::max(patch.bounds.maxX, x);
        patch.bounds.minZ = std::min(patch.bounds.minZ, z);
        patch.bounds.maxZ = std::max(patch.bounds.maxZ, z);
        patch.bounds.vertices.push_back({x, z});
    }
    patch.bounds.minX -= 0.02f;
    patch.bounds.maxX += 0.02f;
    patch.bounds.minZ -= 0.02f;
    patch.bounds.maxZ += 0.02f;
    return patch;
}

bool pointInTriangle2D(float px, float pz, float ax, float az, float bx, float bz, float cx, float cz) {
    const float v0x = cx - ax, v0z = cz - az;
    const float v1x = bx - ax, v1z = bz - az;
    const float v2x = px - ax, v2z = pz - az;
    const float d00 = v0x * v0x + v0z * v0z;
    const float d01 = v0x * v1x + v0z * v1z;
    const float d02 = v0x * v2x + v0z * v2z;
    const float d11 = v1x * v1x + v1z * v1z;
    const float d12 = v1x * v2x + v1z * v2z;
    const float denom = d00 * d11 - d01 * d01;
    if (std::abs(denom) < 1e-12f) return false;
    const float inv = 1.f / denom;
    const float u = (d11 * d02 - d01 * d12) * inv;
    const float v = (d00 * d12 - d01 * d02) * inv;
    return u >= -0.02f && v >= -0.02f && (u + v) <= 1.02f;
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

    const float mx = (a[0] + b[0] + c[0]) * (1.f / 3.f);
    const float mz = (a[2] + b[2] + c[2]) * (1.f / 3.f);
    // Covers 14-bit quantization rounding below the plane (-1.2 mm) and +1.0 mm extruded floor decal skirts above it.
    constexpr float kPlaneBelow = -0.0012f;
    constexpr float kPlaneAbove = 0.0025f;
    for (const auto &patch : patches) {
        if (mx < patch.minX || mx > patch.maxX || mz < patch.minZ || mz > patch.maxZ) continue;
        const float da = a[1] - (patch.pd - patch.px * a[0] - patch.pz * a[2]);
        if (da < kPlaneBelow || da > kPlaneAbove) continue;
        const float db = b[1] - (patch.pd - patch.px * b[0] - patch.pz * b[2]);
        if (db < kPlaneBelow || db > kPlaneAbove) continue;
        const float dc = c[1] - (patch.pd - patch.px * c[0] - patch.pz * c[2]);
        if (dc < kPlaneBelow || dc > kPlaneAbove) continue;
        for (size_t k = 0; k + 2 < patch.vertices.size(); k += 3) {
            if (pointInTriangle2D(mx, mz,
                                  patch.vertices[k][0], patch.vertices[k][1],
                                  patch.vertices[k + 1][0], patch.vertices[k + 1][1],
                                  patch.vertices[k + 2][0], patch.vertices[k + 2][1]))
                return true;
        }
    }
    return false;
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
        Primitive draw{Uint32(indices.size()), Uint32(patch.vertices.size()), Uint32(arena.materials.size())};
        patch.material.maps[3] = arena.floorPrintMap;
        arena.materials.push_back(patch.material);
        for (const auto &v : patch.vertices) {
            for (int i = 0; i < 3; ++i) draw.extent[i] = std::max(draw.extent[i], std::abs(v.position[i]));
            const auto index = Uint32(vertices.size());
            vertices.push_back(v);
            indices.push_back(index);
            if (trace) {
                ray.indices.push_back(index);
                if (ray.indices.size() % 3 == 0) ray.surfaces.push_back({{v.normal[0], v.normal[1], v.normal[2]}, draw.material});
            }
        }
        arena.draws.push_back(draw);
        arena.shadowDraws.push_back(draw);
    }
    logMsg(LogLevel::Info, "Field print patches=", patches.size(), " atlas=", texture->GetDesc().Width, "x", texture->GetDesc().Height,
           " mode=", replaced.exactIndexMatch ? "index" : "geometric");
    return replaced;
}
} // namespace simrender::asset_io
