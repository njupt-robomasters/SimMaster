#pragma once
#include "asset_io.hpp"
#include "gltf_io.hpp"
#include <cmath>
#include <map>
#include <memory>
#include <utility>

namespace render::asset_io {

using GltfDocument = std::unique_ptr<cgltf_data, decltype(&cgltf_free)>;
GltfDocument loadGltfDocument(const std::string &name, const char *kind);
Material readPbrFactors(const cgltf_material &src, float normalScale);

using TextureCache = std::map<std::pair<std::string, bool>, int>;

// A GLB resolves relative URIs from its own directory. Its texture table and
// cache can span multiple documents in the same arena or resident robot set.
struct SceneTextures {
    IRenderDevice *device;
    IDeviceContext *context;
    std::vector<RefCntAutoPtr<ITexture>> &textures;
    TextureCache &cache;
    fs::path root;
    const fs::path &file;
    const fs::path *robotPackage = nullptr;

    // Arena textures are required. Resident assets supply their own defaults.
    void bind(Material &m, const cgltf_material &src, int white = -1, int normal = -1, int mr = -1) const;

  private:
    int load(const cgltf_texture_view &view, bool srgb, int fallback) const;
};

struct TriangleAttributes {
    const cgltf_primitive &primitive;
    const cgltf_accessor *position = cgltf_find_accessor(&primitive, cgltf_attribute_type_position, 0);
    const cgltf_accessor *normal = cgltf_find_accessor(&primitive, cgltf_attribute_type_normal, 0);
    const cgltf_accessor *uv = cgltf_find_accessor(&primitive, cgltf_attribute_type_texcoord, 0);

    bool complete(bool requireNonEmpty = false) const {
        return position && (!requireNonEmpty || position->count) && normal && uv &&
               primitive.indices && (!requireNonEmpty || primitive.indices->count) && primitive.material &&
               primitive.type == cgltf_primitive_type_triangles && primitive.indices->count % 3 == 0;
    }
    bool read(size_t index, Vertex &v, const float *transform, const float *normalMatrix) const {
        if (!cgltf_accessor_read_float(position, index, v.position, 3) ||
            !cgltf_accessor_read_float(normal, index, v.normal, 3) ||
            !cgltf_accessor_read_float(uv, index, v.uv, 2)) return false;
        if (transform) transformVertexAffine(v.position, v.normal, transform, normalMatrix);
        return true;
    }
};

void fitPrimitiveBounds(Primitive &draw, const std::vector<Vertex> &vertices, Uint32 base);

inline float triangleArea(const float *a, const float *b, const float *c) {
    const float vx = b[0] - a[0], vy = b[1] - a[1], vz = b[2] - a[2];
    const float wx = c[0] - a[0], wy = c[1] - a[1], wz = c[2] - a[2];
    return .5f * std::hypot(vy * wz - vz * wy, vz * wx - vx * wz, vx * wy - vy * wx);
}

inline void appendRayTriangle(RayMesh &part, unsigned material, const std::vector<Vertex> &vertices,
                              const Uint32 *ids) {
    const auto &a = vertices[ids[0]], &b = vertices[ids[1]], &c = vertices[ids[2]];
    part.indices.insert(part.indices.end(), ids, ids + 3);
    HitSurface surface{{}, material};
    for (unsigned k = 0; k < 3; ++k)
        surface.normal[k] = (a.normal[k] + b.normal[k] + c.normal[k]) / 3.f;
    part.surfaces.push_back(surface);
}

} // namespace render::asset_io
