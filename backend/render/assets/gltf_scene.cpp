#include "gltf_scene.hpp"
#include <algorithm>
#include <stdexcept>

namespace render::asset_io {

GltfDocument loadGltfDocument(const std::string &name, const char *kind) {
    cgltf_options options{};
    options.file.read = readGltfFile;
    cgltf_data *parsed = nullptr;
    if (cgltf_parse_file(&options, name.c_str(), &parsed) != cgltf_result_success)
        throw std::runtime_error(std::string("Cannot open ") + kind + " GLB: " + name);
    GltfDocument document(parsed, cgltf_free);
    requireEmbeddedGeometry(parsed);
    if (cgltf_load_buffers(&options, parsed, name.c_str()) != cgltf_result_success)
        throw std::runtime_error(std::string("Invalid ") + kind + " GLB: " + name);
    decodeMeshoptBuffers(parsed);
    if (cgltf_validate(parsed) != cgltf_result_success)
        throw std::runtime_error(std::string("Invalid ") + kind + " GLB: " + name);
    return document;
}

Material readPbrFactors(const cgltf_material &src, float normalScale) {
    const auto &p = src.pbr_metallic_roughness;
    Material m{};
    std::copy_n(p.base_color_factor, 4, m.base.begin());
    std::copy_n(src.emissive_factor, 3, m.emission.begin());
    m.emission[3] = src.has_emissive_strength ? src.emissive_strength.emissive_strength : 1.f;
    m.factors = {p.roughness_factor, p.metallic_factor, normalScale, 0.f};
    return m;
}

int SceneTextures::load(const cgltf_texture_view &view, bool srgb, int fallback) const {
    // Venue maps are optional, but a declared image must be available in the selected bundle.
    if (view.texture && !robotPackage) fallback = -1;
    const auto *img = resolveTextureImage(view.texture);
    if (!img) {
        if (fallback >= 0) return fallback;
        throw std::runtime_error("Missing arena texture in " + file.u8string());
    }

    auto cached = [&](std::string name, auto decode) {
        auto key = std::make_pair(std::move(name), srgb);
        // A failed robot profile is skipped. Only publish its decoded textures
        // so rollback can discard the profile's entire suffix of the table.
        if (robotPackage) {
            if (auto found = cache.find(key); found != cache.end()) return found->second;
            const auto index = static_cast<int>(textures.size());
            textures.push_back(decode(key.first));
            cache.emplace(key, index);
            return index;
        }
        auto [entry, fresh] = cache.emplace(key, static_cast<int>(textures.size()));
        if (fresh) textures.push_back(decode(key.first));
        return entry->second;
    };
    if (img->uri) {
        const auto path = resolveImageUriPath(root, file.parent_path(), img->uri);
        if (robotPackage && !render::isAssetPath(*robotPackage, path))
            throw std::runtime_error("Robot texture outside package: " + path.u8string());
        std::error_code ec;
        if (fallback >= 0 && !fs::is_regular_file(path, ec)) return fallback;
        return cached(path.u8string(), [&](const std::string &) {
            return loadImage(device, context, path, srgb);
        });
    }
    if (const auto *buffer = img->buffer_view) {
        if (const auto *bytes = cgltf_buffer_view_data(buffer)) {
            auto key = file.u8string() + "#bv" + std::to_string(buffer->offset) + ":" + std::to_string(buffer->size);
            return cached(std::move(key), [&](const std::string &name) {
                return loadImageFromMemory(device, context, name, bytes, buffer->size, srgb);
            });
        }
    }
    if (fallback >= 0) return fallback;
    throw std::runtime_error("Missing external or embedded arena texture in " + file.u8string());
}

void SceneTextures::bind(Material &m, const cgltf_material &src, int white, int normal, int mr) const {
    const auto &p = src.pbr_metallic_roughness;
    m.alphaBlend = src.alpha_mode == cgltf_alpha_mode_blend;
    if (!m.alphaBlend) m.base[3] = 1.f;
    m.maps = {load(p.base_color_texture, true, white), load(src.normal_texture, false, normal),
              load(p.metallic_roughness_texture, false, mr), 0};
    m.maps[3] = src.emissive_texture.texture ? load(src.emissive_texture, true, white) : m.maps[0];
}

void fitPrimitiveBounds(Primitive &draw, const std::vector<Vertex> &vertices, Uint32 base) {
    for (unsigned axisIndex = 0; axisIndex < 3; ++axisIndex) {
        float low = vertices[base].position[axisIndex], high = low;
        for (size_t vertex = base + 1; vertex < vertices.size(); ++vertex) {
            low = std::min(low, vertices[vertex].position[axisIndex]);
            high = std::max(high, vertices[vertex].position[axisIndex]);
        }
        draw.center[axisIndex] = (high + low) * .5f;
        draw.extent[axisIndex] = (high - low) * .5f + .0001f;
    }
}

} // namespace render::asset_io
