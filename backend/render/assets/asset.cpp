#define CGLTF_IMPLEMENTATION
#include "asset_io.hpp"
#include "armor.hpp"
#include "logger.hpp"
#include "gltf_io.hpp"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <fstream>
#include <functional>
#include <limits>
#include <map>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <tuple>

using namespace Diligent;
namespace fs = std::filesystem;

using namespace render::asset_io;

namespace {
struct Metadata {
    std::string text;
    std::vector<jsmntok_t> tokens;
    explicit Metadata(std::string json) : text(std::move(json)) {
        jsmn_parser parser;
        jsmn_init(&parser);
        int count = jsmn_parse(&parser, text.data(), text.size(), nullptr, 0);
        if (count <= 0) throw std::runtime_error("Invalid GLB metadata");
        tokens.resize(count);
        jsmn_init(&parser);
        if (jsmn_parse(&parser, text.data(), text.size(), tokens.data(), tokens.size()) != count ||
            tokens.front().type != JSMN_OBJECT)
            throw std::runtime_error("Invalid metadata");
    }
    std::string value(int index) const {
        const auto &token = tokens.at(index);
        return text.substr(token.start, token.end - token.start);
    }
    int find(const std::string &key) const {
        for (int index = 1; index < int(tokens.size()); index = cgltf_skip_json(tokens.data(), index + 1))
            if (value(index) == key) return index + 1;
        throw std::runtime_error("Missing metadata: " + key);
    }
};

} // namespace

ArenaAsset::ArenaAsset(IRenderDevice *device, IDeviceContext *context, const fs::path &path,
                       const SharedRenderAssets &shared, const LoadProgressCallback &onProgress) {
    auto report = [&](const std::string &stage, const std::string &label, int pct) {
        if (onProgress) onProgress(stage, label, pct);
    };
    auto started = std::chrono::steady_clock::now();
    const auto root = path.parent_path();
    arenaId = root.filename().u8string();
    const auto propsDir = root / "props";
    const auto prop = propsDir / "outpost.glb";
    const auto assemblyPath = root / "physics" / "props.xml";
    assembled = fs::is_regular_file(assemblyPath);
    if (assembled) propAssembly = render::mjcf::load(assemblyPath);

    int armorMap = -1;
    std::vector<Vertex> vertexData;
    std::vector<Uint32> indexData;
    std::map<std::tuple<int, int, int, unsigned>, ArmorEmitter> propLightClusters;
    const bool trace =
        device->GetDeviceInfo().Features.RayTracing == DEVICE_FEATURE_STATE_ENABLED &&
        (device->GetAdapterInfo().RayTracing.CapFlags & RAY_TRACING_CAP_FLAG_INLINE_RAY_TRACING);
    std::map<std::pair<std::string, bool>, int> cache;

    float fieldMinX = std::numeric_limits<float>::max();
    float fieldMaxX = std::numeric_limits<float>::lowest();
    float fieldMinY = std::numeric_limits<float>::max();
    float fieldMinZ = std::numeric_limits<float>::max();
    float fieldMaxZ = std::numeric_limits<float>::lowest();

    auto loadTexForFile = [&](const fs::path &file, const cgltf_texture_view &view, bool srgb) {
        const auto *img = resolveTextureImage(view.texture);
        if (!img)
            throw std::runtime_error("Missing arena texture in " + file.u8string());
        if (img->uri) {
            const auto resolvedPath = resolveImageUriPath(root.parent_path().parent_path(), file.parent_path(), img->uri);
            auto key = std::make_pair(resolvedPath.u8string(), srgb);
            auto [entry, fresh] = cache.emplace(key, static_cast<int>(textures.size()));
            if (fresh) textures.push_back(loadImage(device, context, resolvedPath, srgb));
            return entry->second;
        }
        if (img->buffer_view) {
            if (const auto *bytes = cgltf_buffer_view_data(img->buffer_view)) {
                auto key = std::make_pair(file.u8string() + "#bv" + std::to_string(img->buffer_view->offset) + ":" + std::to_string(img->buffer_view->size), srgb);
                auto [entry, fresh] = cache.emplace(key, static_cast<int>(textures.size()));
                if (fresh) textures.push_back(loadImageFromMemory(device, context, key.first, bytes, img->buffer_view->size, srgb));
                return entry->second;
            }
        }
        throw std::runtime_error("Missing external or embedded arena texture in " + file.u8string());
    };

    auto append = [&](const fs::path &file, bool trackFieldBounds = false) {
        cgltf_options options{};
        options.file.read = render::asset_io::readGltfFile;
        cgltf_data *parsed = nullptr;
        auto name = file.u8string();
        if (cgltf_parse_file(&options, name.c_str(), &parsed) != cgltf_result_success)
            throw std::runtime_error("Cannot open arena GLB: " + name);
        std::unique_ptr<cgltf_data, decltype(&cgltf_free)> document(parsed, cgltf_free);
        requireEmbeddedGeometry(parsed);
        if (cgltf_load_buffers(&options, parsed, name.c_str()) != cgltf_result_success)
            throw std::runtime_error("Invalid arena GLB: " + name);
        decodeMeshoptBuffers(parsed);
        if (cgltf_validate(parsed) != cgltf_result_success)
            throw std::runtime_error("Invalid arena GLB: " + name);
        auto *scene = parsed->scene ? parsed->scene : parsed->scenes;
        if (!scene || !scene->nodes_count) throw std::runtime_error("Empty scene: " + name);
        const bool isProp = assembled && file == prop;
        const bool deviceProp = assembled && !isProp && file.parent_path() == propsDir;
        if (assembled && (deviceProp || isProp || file == path)) {
            Metadata metadata(parsed->asset.extras.data ? parsed->asset.extras.data : "{}");
            if (metadata.value(metadata.find("stepSha256")) != propAssembly.stepSha256)
                throw std::runtime_error("Mismatched field/prop STEP source");
        }
        const size_t offset = materials.size();
        std::map<std::string, unsigned> surfaces;
        for (size_t i = 0; i < parsed->materials_count; ++i) {
            const auto &src = parsed->materials[i];
            const auto &p = src.pbr_metallic_roughness;
            if (!src.has_pbr_metallic_roughness) throw std::runtime_error("Missing PBR material");
            Material m{};
            std::copy_n(p.base_color_factor, 4, m.base.begin());
            std::copy_n(src.emissive_factor, 3, m.emission.begin());
            m.emission[3] = src.has_emissive_strength ? src.emissive_strength.emissive_strength : 1.f;
            m.factors = {p.roughness_factor, p.metallic_factor, src.normal_texture.scale, 0.f};
            if (deviceProp) {
                Metadata info(src.extras.data ? src.extras.data : "{}");
                auto channel = [&](const char *key, unsigned limit) {
                    const auto value = std::stoul(info.value(info.find(key)));
                    if (value > limit) throw std::runtime_error("Invalid prop channel: " + name);
                    return float(value);
                };
                const float role = channel("lightRole", render::armor::Base);
                if (role > 16 && role != render::armor::Base) throw std::runtime_error("Invalid device light role");
                m.animation = {channel("joint", PropTransformCount - 1), role, channel("team", 1),
                               channel("slot", role == 7 ? 36 : 5)};
                if (m.animation[0] >= RedRobotGroup && m.animation[0] < TurnGroup)
                    throw std::runtime_error("Reserved device joint");
            }
            if (src.name) {
                std::string materialName = src.name;
                // Static enclosures use the unlit material slot. Printed deck patches
                // override it with their own atlas binding in buildFloorPrint.
                if (trackFieldBounds && (materialName == "Perimeter guard wall" ||
                    materialName == "Industrial field concrete" || materialName.rfind("CAD (", 0) == 0))
                    m.animation[2] = 5.f;
                if (trackFieldBounds && assembled)
                    surfaces[materialName] = static_cast<unsigned>(materials.size());
                const auto binding = materialName.find("[prop ");
                if (binding != std::string::npos) {
                    std::istringstream values(materialName.substr(binding + 6));
                    unsigned group, role, team, slot;
                    char close;
                    if (!(values >> group >> role >> team >> slot >> close) || close != ']' ||
                        group >= RedRobotGroup || role > 11 || team > 1 || slot > 5)
                        throw std::runtime_error("Invalid prop binding: " + materialName);
                    m.animation = {float(group), float(role), float(team), float(slot)};
                }
            }
            if (trackFieldBounds && src.name && std::string(src.name) == "Matte PVC court") m.factors[3] = 2.f;
            if (src.name && std::string(src.name).rfind("Tech core LED ", 0) == 0) m.factors[3] = -1.f;
            m.alphaBlend = src.alpha_mode == cgltf_alpha_mode_blend;
            if (!m.alphaBlend) m.base[3] = 1.f;
            m.maps = {loadTexForFile(file, p.base_color_texture, true),
                      loadTexForFile(file, src.normal_texture, false),
                      loadTexForFile(file, p.metallic_roughness_texture, false), 0};
            m.maps[3] = src.emissive_texture.texture ? loadTexForFile(file, src.emissive_texture, true) : m.maps[0];
            materials.push_back(m);
        }
        FloorPrintReplacement replaced;
        if (!surfaces.empty() && parsed->bin && parsed->file_data) {
            const auto size = static_cast<const char *>(parsed->bin) - static_cast<const char *>(parsed->file_data)
                            + parsed->bin_size;
            replaced = buildFloorPrint(*this, device, context, file, parsed->file_data, size,
                                       vertexData, indexData, surfaces, trace);
        }
        std::function<void(cgltf_node *, int, const std::string &)> visit = [&](cgltf_node *node, int joint, const std::string &inheritedName) {
            const std::string nodeName = (node->name && node->name[0]) ? std::string(node->name) : inheritedName;
            if (isProp && nodeName == "rotor_armor") joint = 1;
            if (isProp && nodeName == "static_base") joint = 0;
            for (size_t child = 0; child < node->children_count; ++child) visit(node->children[child], joint, nodeName);
            auto *mesh = node->mesh;
            if (!mesh) return;
            if (isProp && joint < 0) throw std::runtime_error("Unbound prop node: " + nodeName);
            float world[16], normalMat[9];
            cgltf_node_transform_world(node, world);
            if (!computeNormalMatrix(world, normalMat))
                throw std::runtime_error("Degenerate or mirrored node transform: " + nodeName);
            const bool applyTransform = node->parent || node->has_rotation || node->has_matrix || node->has_translation || node->has_scale;
            for (size_t i = 0; i < mesh->primitives_count; ++i) {
                auto &pr = mesh->primitives[i];
                const std::string matName = pr.material && pr.material->name ? pr.material->name : "";
                auto pos = cgltf_find_accessor(&pr, cgltf_attribute_type_position, 0);
                auto normal = cgltf_find_accessor(&pr, cgltf_attribute_type_normal, 0);
                auto uv = cgltf_find_accessor(&pr, cgltf_attribute_type_texcoord, 0);
                if (!pos || !normal || !uv || !pr.indices || !pr.material ||
                    pr.type != cgltf_primitive_type_triangles || pr.indices->count % 3)
                    throw std::runtime_error("Incomplete arena triangle attributes");
                const bool floorPrint = matName.rfind("Floor markings ", 0) == 0 || matName == "Floor print undercoat";
                Uint32 base = static_cast<Uint32>(vertexData.size());
                vertexData.resize(base + pos->count);
                for (size_t j = 0; j < pos->count; ++j) {
                    auto &v = vertexData[base + j];
                    if (!cgltf_accessor_read_float(pos, j, v.position, 3) ||
                        !cgltf_accessor_read_float(normal, j, v.normal, 3) ||
                        !cgltf_accessor_read_float(uv, j, v.uv, 2))
                        throw std::runtime_error("Unreadable arena attributes");
                    if (applyTransform) {
                        transformVertexAffine(v.position, v.normal, world, normalMat);
                    }
                    if (trackFieldBounds) {
                        fieldMinX = std::min(fieldMinX, v.position[0]);
                        fieldMaxX = std::max(fieldMaxX, v.position[0]);
                        fieldMinY = std::min(fieldMinY, v.position[1]);
                        fieldMinZ = std::min(fieldMinZ, v.position[2]);
                        fieldMaxZ = std::max(fieldMaxZ, v.position[2]);
                    }
                }
                Primitive draw{static_cast<Uint32>(indexData.size()), static_cast<Uint32>(pr.indices->count),
                               static_cast<Uint32>(offset + (pr.material - parsed->materials))};
                for (unsigned axisIndex = 0; axisIndex < 3; ++axisIndex) {
                    float low = vertexData[base].position[axisIndex], high = low;
                    for (size_t vertex = base + 1; vertex < vertexData.size(); ++vertex) {
                        low = std::min(low, vertexData[vertex].position[axisIndex]);
                        high = std::max(high, vertexData[vertex].position[axisIndex]);
                    }
                    draw.center[axisIndex] = (high + low) * .5f;
                    draw.extent[axisIndex] = (high - low) * .5f + .0001f;
                }
                for (size_t j = 0; j < pr.indices->count; j += 3) {
                    const auto i0 = cgltf_accessor_read_index(pr.indices, j);
                    const auto i1 = cgltf_accessor_read_index(pr.indices, j + 1);
                    const auto i2 = cgltf_accessor_read_index(pr.indices, j + 2);
                    if (i0 >= pos->count || i1 >= pos->count || i2 >= pos->count)
                        throw std::runtime_error("Invalid arena index");
                    const Uint32 v0 = base + static_cast<Uint32>(i0);
                    const Uint32 v1 = base + static_cast<Uint32>(i1);
                    const Uint32 v2 = base + static_cast<Uint32>(i2);
                    if (replaced.shouldRemoveFace(draw.material, j / 3,
                                                  vertexData[v0].position,
                                                  vertexData[v1].position,
                                                  vertexData[v2].position))
                        continue;
                    indexData.push_back(v0);
                    indexData.push_back(v1);
                    indexData.push_back(v2);
                }
                draw.count = static_cast<Uint32>(indexData.size() - draw.first);
                if (!draw.count) continue;
                const auto sourceMaterial = draw.material;
                if (deviceProp && nodeName != "joint_" + std::to_string(unsigned(materials[draw.material].animation[0])))
                    throw std::runtime_error("Mismatched rigid body: " + nodeName);
                for (unsigned team = 0; team < (isProp ? 2u : 1u); ++team) {
                    if (isProp) {
                        auto material = materials[sourceMaterial];
                        Metadata extras(pr.material->extras.data ? pr.material->extras.data : "{}");
                        const int role = std::stoi(extras.value(extras.find("lightRole")));
                        material.animation = {float((joint ? OutpostRedGroup : OutpostFootGroup) + team), float(role),
                                              float(team), 0};
                        if ((role == 4 || role == 16) && team) {
                            material.base = {.008f, .055f, 1, 1};
                            material.emission = {.008f, .055f, 1, material.emission[3]};
                        }
                        draw.material = unsigned(materials.size());
                        materials.push_back(material);
                    }
                    auto &surfaceMaterial = materials[draw.material];
                    const auto role = surfaceMaterial.animation[1];
                    const bool screen = role == render::armor::Base || role == render::armor::Outpost;
                    if (screen) {
                        configureScreen(surfaceMaterial, draw.center, armorMap);
                        // Separate emitters preserve each STEP screen normal and the rotor pivot.
                        ArmorEmitter lamp;
                        lamp.position = draw.center;
                        lamp.animation = surfaceMaterial.animation;
                        lamp.area = render::armor::Width * render::armor::Height;
                        const int tile = role == render::armor::Base ? render::armor::BaseTile : render::armor::OutpostTile;
                        lamp.coverage = shared.armorCoverage[tile - 1];
                        std::copy_n(vertexData[base].normal, 3, lamp.outward.begin());
                        propLights.push_back(lamp);
                    }
                    if (draw.visible)
                        (surfaceMaterial.alphaBlend ? transparentDraws : draws).push_back(draw);
                    const auto animation = materials[draw.material].animation[0];
                    if (!floorPrint && !materials[draw.material].alphaBlend) {
                        if (animation >= 1.f) movingDraws.push_back(draw);
                        else shadowDraws.push_back(draw);
                    }
                    if (!screen && (matName.rfind("Prop LEDs ", 0) == 0 || matName.rfind("Tech core LED ", 0) == 0)) {
                        const auto &material = materials[draw.material];
                        for (unsigned j = draw.first; j < indexData.size(); j += 3) {
                            const auto &a = vertexData[indexData[j]].position;
                            const auto &b = vertexData[indexData[j + 1]].position;
                            const auto &c = vertexData[indexData[j + 2]].position;
                            const float vx = b[0] - a[0], vy = b[1] - a[1], vz = b[2] - a[2];
                            const float wx = c[0] - a[0], wy = c[1] - a[1], wz = c[2] - a[2];
                            const float area = .5f * std::hypot(vy * wz - vz * wy, vz * wx - vx * wz, vx * wy - vy * wx);
                            if (area <= 1.e-8f) continue;
                            const float x = (a[0] + b[0] + c[0]) / 3;
                            const float y = (a[1] + b[1] + c[1]) / 3;
                            const float z = (a[2] + b[2] + c[2]) / 3;
                            constexpr float cell = .45f;
                            const auto key = std::make_tuple(static_cast<int>(std::floor(x / cell)),
                                                             static_cast<int>(std::floor(y / cell)),
                                                             static_cast<int>(std::floor(z / cell)), draw.material);
                            auto &light = propLightClusters[key];
                            light.animation = material.animation;
                            if (material.animation[1] == 1 || (material.animation[1] >= 7 && material.animation[1] <= 10)) {
                                float sign = material.animation[2] == 0 ? 1.f : -1.f;
                                light.outward = {sign * .70710678f, 0, sign * .70710678f};
                            } else if (matName.rfind("Prop LEDs white R", 0) == 0) {
                                light.outward = {x > 0 ? -1.f : 1.f, 0, 0};
                            }
                            light.area += area;
                            light.position[0] += area * x;
                            light.position[1] += area * y;
                            light.position[2] += area * z;
                            for (unsigned k = 0; k < 3; ++k)
                                light.radiance[k] = material.emission[k] * material.emission[3];
                        }
                    }
                    if (trace && !floorPrint && !materials[draw.material].alphaBlend) {
                        for (unsigned j = draw.first; j < indexData.size(); j += 3) {
                            const auto *ids = &indexData[j];
                            const auto &a = vertexData[ids[0]], &b = vertexData[ids[1]], &c = vertexData[ids[2]];
                            unsigned group = static_cast<unsigned>(animation);
                            auto &part = rayMeshes[group];
                            part.indices.insert(part.indices.end(), ids, ids + 3);
                            HitSurface surface{{}, draw.material};
                            for (unsigned k = 0; k < 3; ++k)
                                surface.normal[k] = (a.normal[k] + b.normal[k] + c.normal[k]) / 3.f;
                            part.surfaces.push_back(surface);
                        }
                    }
                }
            }
        };
        for (size_t index = 0; index < scene->nodes_count; ++index) visit(scene->nodes[index], -1, "");
    };

    report("load_field", "splash.LoadingArenaAndProps", 20);
    if (arenaId == "lab_flat") {
        // Render-3.3: Infinite anti-aliased flat ground (no 32m perimeter walls).
        // Vertex shader snaps XZ in 10m increments with the camera while fragment shader renders
        // analytically filtered fwidth() world-space 1m/5m grid lines + origin crosshairs.
        const int whiteTex = static_cast<int>(textures.size());
        textures.push_back(createSolidTexture(device, "Lab flat white", 255, 255, 255, 255));
        const int flatNormTex = static_cast<int>(textures.size());
        textures.push_back(createSolidTexture(device, "Lab flat normal", 128, 128, 255, 255));

        Material groundMat{};
        groundMat.base = {1.f, 1.f, 1.f, 1.f};
        groundMat.emission = {0.f, 0.f, 0.f, 0.f};
        groundMat.factors = {0.58f, 0.08f, 0.f, 0.f};
        groundMat.animation = {0.f, 18.f, 0.f, 0.f}; // 18 = procedural infinite anti-aliased lab grid
        groundMat.maps = {whiteTex, flatNormTex, whiteTex, whiteTex};
        const Uint32 matIdx = static_cast<Uint32>(materials.size());
        materials.push_back(groundMat);

        const Uint32 firstVertex = static_cast<Uint32>(vertexData.size());
        const Uint32 firstIndex = static_cast<Uint32>(indexData.size());
        constexpr int kGridN = 8;
        constexpr float kHalfSpan = 200.f;
        for (int iz = 0; iz <= kGridN; ++iz) {
            const float z = -kHalfSpan + (2.f * kHalfSpan * static_cast<float>(iz)) / static_cast<float>(kGridN);
            for (int ix = 0; ix <= kGridN; ++ix) {
                const float x = -kHalfSpan + (2.f * kHalfSpan * static_cast<float>(ix)) / static_cast<float>(kGridN);
                vertexData.push_back({{x, 0.f, z}, {0.f, 1.f, 0.f}, {x, z}});
            }
        }
        auto &rayPart = rayMeshes[0];
        for (int iz = 0; iz < kGridN; ++iz) {
            for (int ix = 0; ix < kGridN; ++ix) {
                const Uint32 v00 = firstVertex + static_cast<Uint32>(iz * (kGridN + 1) + ix);
                const Uint32 v10 = v00 + 1;
                const Uint32 v01 = v00 + static_cast<Uint32>(kGridN + 1);
                const Uint32 v11 = v01 + 1;
                const Uint32 tri0[3] = {v00, v01, v10};
                const Uint32 tri1[3] = {v10, v01, v11};
                indexData.insert(indexData.end(), tri0, tri0 + 3);
                indexData.insert(indexData.end(), tri1, tri1 + 3);
                if (trace) {
                    rayPart.indices.insert(rayPart.indices.end(), tri0, tri0 + 3);
                    rayPart.surfaces.push_back({{0.f, 1.f, 0.f}, matIdx});
                    rayPart.indices.insert(rayPart.indices.end(), tri1, tri1 + 3);
                    rayPart.surfaces.push_back({{0.f, 1.f, 0.f}, matIdx});
                }
            }
        }

        Primitive pr{firstIndex, static_cast<Uint32>(indexData.size()) - firstIndex, matIdx};
        pr.venue = false;
        pr.visible = true;
        pr.center = {0.f, 0.f, 0.f};
        pr.extent = {1e6f, 1.f, 1e6f}; // Never frustum-cull infinite ground
        draws.push_back(pr);

        arenaHalfW = 16.f;
        arenaHalfD = 16.f;
        floorBaseY = 0.f;
        hasVenue = false;
    } else {
        append(path, true);
        const auto perimeter = root / "perimeter.glb";
        if (fs::is_regular_file(perimeter)) {
            append(perimeter);
            render::logMsg(render::LogLevel::Debug, "Loaded perimeter: ", arenaId);
        }
    }

    if (assembled) {
        arenaHalfW = 14.f;
        arenaHalfD = 7.5f;
        floorBaseY = -0.265f;
    } else if (arenaId != "lab_flat" && fieldMaxX > fieldMinX && fieldMaxZ > fieldMinZ) {
        arenaHalfW = std::max(2.5f, std::max(std::abs(fieldMinX), std::abs(fieldMaxX)));
        arenaHalfD = std::max(2.5f, std::max(std::abs(fieldMinZ), std::abs(fieldMaxZ)));
        floorBaseY = std::isfinite(fieldMinY) ? (fieldMinY - 0.04f) : -0.05f;
    }

    if (assembled) {
        hasVenue = shared.venue.loaded;
        armorMap = int(textures.size());
        textures.push_back(shared.armorAtlas);
        const std::pair<const char *, int> deviceProgress[] = {
            {"base", 40}, {"station", 48}, {"energy", 56}, {"core", 64}};
        for (const auto &[deviceName, pct] : deviceProgress) {
            report("load_props", "splash.LoadingArenaAndProps", pct);
            append(propsDir / (std::string(deviceName) + ".glb"));
        }
        report("load_props", "splash.LoadingArenaAndProps", 70);
        append(prop);
    } else if (arenaId != "lab_flat" && arenaHalfW <= 10.f) {
        hasVenue = shared.venue.loaded;
    }

    if (assembled) mountStickers(*this, device, context, root, vertexData, indexData);

    propLights.reserve(propLightClusters.size());
    for (auto &[key, light] : propLightClusters) {
        (void)key;
        if (light.area <= 0) continue;
        for (float &coordinate : light.position) coordinate /= light.area;
        propLights.push_back(light);
    }

    // Sample the finished surface, including the replacement print meshes. The
    // broadest horizontal facets exclude narrow seams, vertical skirts and pads.
    float largest[2]{};
    for (const auto &part : draws) {
        if (materials[part.material].factors[3] != 2.f) continue;
        for (unsigned i = part.first; i < part.first + part.count; i += 3) {
            const auto &face = vertexData[indexData[i]];
            if (face.normal[1] < .99f) continue;
            const auto &a = face.position;
            const auto &b = vertexData[indexData[i + 1]].position;
            const auto &c = vertexData[indexData[i + 2]].position;
            const float area = std::abs((b[0] - a[0]) * (c[2] - a[2]) - (c[0] - a[0]) * (b[2] - a[2]));
            const unsigned side = a[2] + b[2] + c[2] > 0.f ? 1 : 0;
            if (area <= largest[side]) continue;
            largest[side] = area;
            const auto &n = face.normal;
            courtPlanes[side] = {n[0], n[1], n[2], -(a[0] * n[0] + a[1] * n[1] + a[2] * n[2])};
        }
    }

    const auto uploadStarted = std::chrono::steady_clock::now();
    report("upload_gpu", "splash.CompilingShadersAndLighting", 79);
    vertexCount = static_cast<unsigned>(vertexData.size());
    uploadGeometryBuffers(device, vertexData, indexData, trace, vertices, indices);

    std::vector<ArmorEmitter> lights;
    const auto rest = propAssembly.transforms(PropState{});
    std::array<std::array<Uint32, 2>, 64 * 64> cells{};
    for (int z = 0; z < 64; ++z)
        for (int x = 0; x < 64; ++x) {
            auto &cell = cells[z * 64 + x];
            cell[0] = static_cast<Uint32>(lights.size());
            for (const auto &source : propLights) {
                auto location = source.position;
                const auto group = unsigned(source.animation[0]);
                if (assembled && (group == OutpostRedGroup || group == OutpostBlueGroup ||
                                  group == OutpostFootGroup || group == OutpostFootGroup + 1)) {
                    const auto &pose = rest[group];
                    for (int row = 0; row < 3; ++row) {
                        location[row] = pose.data[row][3];
                        for (int col = 0; col < 3; ++col) location[row] += pose.data[row][col] * source.position[col];
                    }
                }
                const float dx = std::max(0.f, std::abs(location[0] - (x - 31.5f)) - .5f);
                const float dz = std::max(0.f, std::abs(location[2] - (z - 31.5f)) - .5f);
                const float reach = group == 1 ? 3.35f : group >= 10 ? 3.f : group > 0 ? 2.2f : 1.5f;
                if (source.area > 0 && dx * dx + dz * dz <= reach * reach) lights.push_back(source);
            }
            cell[1] = static_cast<Uint32>(lights.size()) - cell[0];
        }
    if (lights.empty()) lights.emplace_back();
    auto structured = [&](const auto &data, const char *label, auto &result) {
        BufferDesc desc{};
        desc.Name = label;
        desc.Size = data.size() * sizeof(data[0]);
        desc.ElementByteStride = sizeof(data[0]);
        desc.Mode = BUFFER_MODE_STRUCTURED;
        desc.BindFlags = BIND_SHADER_RESOURCE;
        desc.Usage = USAGE_IMMUTABLE;
        BufferData initial{data.data(), desc.Size};
        device->CreateBuffer(desc, &initial, &result);
        if (!result) throw std::runtime_error(label);
    };
    structured(lights, "LED area light sources", emitters);
    structured(cells, "LED cell ranges", lightCells);

    totalTriangles = 0;
    for (const auto &list : {&draws, &transparentDraws})
        for (const auto &draw : *list) totalTriangles += draw.count / 3;
    if (hasVenue) {
        totalTriangles += shared.venue.venueTriangles;
    }
    totalTriangles += shared.robot.robot.triangleCount;
    totalRayTriangles = 0;
    for (const auto &rm : rayMeshes) totalRayTriangles += rm.surfaces.size();
    if (hasVenue) {
        totalRayTriangles += shared.venue.venueRayTriangles;
    }
    totalRayTriangles += shared.robot.robot.rayTriangleCount;

    const auto done = std::chrono::steady_clock::now();
    render::logMsg(render::LogLevel::Info, "arena=", arenaId, " assembled=", assembled, " hasVenue=", hasVenue,
                      " bounds=", arenaHalfW, "x", arenaHalfD,
                      " scene_triangles=", totalTriangles,
                      " ray_triangles=", totalRayTriangles, " materials=", materials.size(),
                      " glb_ms=", std::chrono::duration<double, std::milli>(uploadStarted - started).count(),
                      " upload_ms=", std::chrono::duration<double, std::milli>(done - uploadStarted).count(),
                      " asset_ms=", std::chrono::duration<double, std::milli>(done - started).count());
}
