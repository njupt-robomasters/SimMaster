#pragma once
#include "armor.hpp"
#include "gltf_io.hpp"
#include <memory>

namespace render::armor {
// Decode once per asset view. A mount adds geometry to its existing parent
// link, never a bone, so the 28-link budget and MJCF pivots are unaffected.
class ModuleGeometry {
    std::unique_ptr<cgltf_data, decltype(&cgltf_free)> document{nullptr, cgltf_free};

  public:
    explicit ModuleGeometry(const std::filesystem::path &root) {
        const auto path = (root / Module).u8string();
        cgltf_options options{};
        options.file.read = asset_io::readGltfFile;
        cgltf_data *data = nullptr;
        if (cgltf_parse_file(&options, path.c_str(), &data) != cgltf_result_success)
            throw std::runtime_error("Cannot parse " + path);
        document.reset(data);
        asset_io::requireEmbeddedGeometry(data);
        if (cgltf_load_buffers(&options, data, path.c_str()) != cgltf_result_success)
            throw std::runtime_error("Cannot load " + path);
        asset_io::decodeMeshoptBuffers(data);
        if (cgltf_validate(data) != cgltf_result_success || !data->nodes_count)
            throw std::runtime_error("Invalid GLB " + path);
    }

    template<class Nodes, class AddMesh>
    void attach(const json::Value &profile, Nodes &nodes, size_t first, AddMesh addMesh) const {
        for (const auto &item : rig::field(rig::field(profile, "mounts"), "armor").asArray()) {
            const Mount m = mount(item);
            auto begin = nodes.begin() + first;
            auto node = std::find_if(begin, nodes.end(), [&](const auto &n) { return n.name == m.link; });
            if (node == nodes.end()) throw std::runtime_error("Missing armor parent: " + m.link);
            for (size_t i = 0; i < document->nodes_count; ++i) {
                const auto &part = document->nodes[i];
                if (!part.mesh) continue;
                // Keep the GLB node scale/offset from Meshopt quantisation.
                float local[16], transform[16]{}, normals[9];
                cgltf_node_transform_world(&part, local);
                for (int col = 0; col < 4; ++col) {
                    const auto *p = local + 4 * col;
                    for (int row = 0; row < 3; ++row)
                        transform[4*col+row] = m.right[row]*p[0] + m.up[row]*p[1] + m.normal[row]*p[2] + m.center[row]*p[3];
                }
                transform[15] = 1.f;
                if (!asset_io::computeNormalMatrix(transform, normals)) throw std::runtime_error("Invalid armor GLB transform");
                addMesh(m, size_t(node - begin), part.mesh, transform, normals);
            }
        }
    }
};
} // namespace render::armor
