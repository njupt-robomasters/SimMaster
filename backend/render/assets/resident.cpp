#include "asset_io.hpp"
#include "logger.hpp"
#include "armor_geometry.hpp"
#include "robot_finish.hpp"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <fstream>
#include <functional>
#include <limits>
#include <map>
#include <memory>
#include <regex>
#include <sstream>
#include <stdexcept>
#include <tuple>

using namespace Diligent;
namespace fs = std::filesystem;

using namespace render::asset_io;

namespace {
using render::json::Value;

using namespace render::rig;

// One vertex/index allocation and one material table back every resident profile.
struct RobotReader {
    IRenderDevice *device;
    IDeviceContext *context;
    RobotGpuAsset &out;
    bool trace;
    const render::armor::ModuleGeometry &module;
    int atlasIndex;
    std::vector<Vertex> vertexData;
    std::vector<Uint32> indexData;
    std::map<std::pair<std::string, bool>, int> cache;
    void add(const fs::path &folder);
};

void RobotReader::add(const fs::path &folder) {
    const auto profile = readManifest(packageFile(folder, "robot.json"));
    const auto &id = field(profile, "profileId").asString();
    auto &robot = out.robot;
    const auto readerTriangleCount = robot.triangleCount;
    if (field(profile, "schemaVersion").asInt() != 4 || id.empty() || id != folder.filename().u8string() || robot.profiles.count(id))
        throw std::runtime_error("Invalid or duplicate robot profile: " + id);
    auto &textures = out.textures;
    auto &materials = out.materials;
    const auto slots = readManifest(packageFile(folder, field(profile, "materialsPath").asString()));
    const auto file = packageFile(folder, field(profile, "visualPath").asString());
    const auto &standing = field(profile, "standingPose");
    RobotRig rig;
    rig.firstNode = robot.nodes.size();
    rig.baseHeight = static_cast<float>(field(standing, "baseHeightM").asDouble(.20));
    rig.bodyHeight = static_cast<float>(field(standing, "bodyHeightM").asDouble(.568));
    const auto firstMaterial = static_cast<Uint32>(materials.size());
    constexpr int defaultWhiteTex = 0, defaultFlatNormalTex = 1, defaultNeutralMrTex = 2;

    auto loadTexForFile = [&](const cgltf_texture_view &view, bool srgb, int fallbackTexIdx) {
        const auto *img = resolveTextureImage(view.texture);
        if (!img)
            return fallbackTexIdx;
        if (img->uri) {
            const auto resolvedPath = resolveImageUriPath(folder.parent_path().parent_path(), file.parent_path(), img->uri);
            if (!render::isAssetPath(folder, resolvedPath))
                throw std::runtime_error("Robot texture outside package: " + resolvedPath.u8string());
            std::error_code ec;
            if (!fs::is_regular_file(resolvedPath, ec))
                return fallbackTexIdx;
            auto key = std::make_pair(resolvedPath.u8string(), srgb);
            if (auto found = cache.find(key); found != cache.end()) return found->second;
            const auto index = static_cast<int>(textures.size());
            textures.push_back(loadImage(device, context, resolvedPath, srgb));
            cache.emplace(key, index);
            return index;
        }
        if (img->buffer_view) {
            if (const auto *bytes = cgltf_buffer_view_data(img->buffer_view)) {
                auto key = std::make_pair(file.u8string() + "#bv" + std::to_string(img->buffer_view->offset) + ":" + std::to_string(img->buffer_view->size), srgb);
                if (auto found = cache.find(key); found != cache.end()) return found->second;
                const auto index = static_cast<int>(textures.size());
                textures.push_back(loadImageFromMemory(device, context, key.first, bytes, img->buffer_view->size, srgb));
                cache.emplace(key, index);
                return index;
            }
        }
        return fallbackTexIdx;
    };

    cgltf_options options{};
    options.file.read = render::asset_io::readGltfFile;
    cgltf_data *parsed = nullptr;
    auto name = file.u8string();
    if (cgltf_parse_file(&options, name.c_str(), &parsed) != cgltf_result_success)
        throw std::runtime_error("Cannot open robot GLB: " + name);
    std::unique_ptr<cgltf_data, decltype(&cgltf_free)> document(parsed, cgltf_free);
    requireEmbeddedGeometry(parsed);
    if (cgltf_load_buffers(&options, parsed, name.c_str()) != cgltf_result_success)
        throw std::runtime_error("Invalid robot GLB: " + name);
    decodeMeshoptBuffers(parsed);
    if (cgltf_validate(parsed) != cgltf_result_success)
        throw std::runtime_error("Invalid robot GLB: " + name);
    auto *scene = parsed->scene ? parsed->scene : parsed->scenes;
    if (!scene || !scene->nodes_count) throw std::runtime_error("Empty robot scene: " + name);
    const auto xmlPivots = readRobotXmlPivots(folder, profile);

    for (size_t i = 0; i < parsed->materials_count; ++i) {
        const auto &src = parsed->materials[i];
        const auto &p = src.pbr_metallic_roughness;
        if (!src.has_pbr_metallic_roughness) throw std::runtime_error("Missing robot PBR material");
        Material m{};
        std::copy_n(p.base_color_factor, 4, m.base.begin());
        std::copy_n(src.emissive_factor, 3, m.emission.begin());
        m.emission[3] = src.has_emissive_strength ? src.emissive_strength.emissive_strength : 1.f;
        m.factors = {p.roughness_factor, p.metallic_factor, src.normal_texture.texture ? src.normal_texture.scale : 0.f, 0.f};
        const std::string matName = src.name ? src.name : "";
        const auto *slot = field(slots, "materials").find(matName);
        if (!slot) throw std::runtime_error("Missing robot material: " + matName);
        const auto &group = field(*slot, "materialGroup").asString();
        if (group == "health_bar") m.animation[1] = 19.f;
        else if (group == "aux_led") m.animation[1] = 20.f;
        else m.animation[2] = static_cast<float>(robotFinish(group));
        if (m.animation[2] != 0.f) m.animation[3] = -1.f;
        m.alphaBlend = src.alpha_mode == cgltf_alpha_mode_blend;
        if (!m.alphaBlend) m.base[3] = 1.f;
        m.maps = {loadTexForFile(p.base_color_texture, true, defaultWhiteTex),
                  loadTexForFile(src.normal_texture, false, defaultFlatNormalTex),
                  loadTexForFile(p.metallic_roughness_texture, false, defaultNeutralMrTex), 0};
        m.maps[3] = src.emissive_texture.texture ? loadTexForFile(src.emissive_texture, true, defaultWhiteTex) : m.maps[0];
        if (const auto *rubber = robotRubber(group)) {
            m.animation[2] = 4.f;
            m.base = *rubber;
            m.factors = {rubberRoughness, 0.f, 0.f, 0.f};
            m.emission = {};
            m.maps = {defaultWhiteTex, defaultFlatNormalTex, defaultNeutralMrTex, defaultWhiteTex};
            m.alphaBlend = false;
        }
        materials.push_back(m);
    }

    auto appendMeshToNode = [&](cgltf_mesh *mesh, RobotNodeAsset &targetNode, size_t targetNodeIdx,
                                bool applyLocalTransform, const float localMat[16], const float normalMat[9],
                                const render::armor::Mount *mount = nullptr) {
        const std::string &targetName = targetNode.name;
        for (size_t i = 0; i < mesh->primitives_count; ++i) {
            auto &pr = mesh->primitives[i];
            auto pos = cgltf_find_accessor(&pr, cgltf_attribute_type_position, 0);
            auto normal = cgltf_find_accessor(&pr, cgltf_attribute_type_normal, 0);
            auto uv = cgltf_find_accessor(&pr, cgltf_attribute_type_texcoord, 0);
            if (!pos || !pos->count || !normal || !uv || !pr.indices || !pr.indices->count || !pr.material ||
                pr.type != cgltf_primitive_type_triangles || pr.indices->count % 3)
                throw std::runtime_error("Incomplete robot triangle attributes in " + targetName);
            Uint32 base = static_cast<Uint32>(vertexData.size());
            vertexData.resize(base + pos->count);
            for (size_t j = 0; j < pos->count; ++j) {
                auto &v = vertexData[base + j];
                if (!cgltf_accessor_read_float(pos, j, v.position, 3) ||
                    !cgltf_accessor_read_float(normal, j, v.normal, 3) ||
                    !cgltf_accessor_read_float(uv, j, v.uv, 2))
                    throw std::runtime_error("Unreadable robot attributes in " + targetName);
                if (applyLocalTransform) {
                    transformVertexAffine(v.position, v.normal, localMat, normalMat);
                }
            }
            Primitive draw{static_cast<Uint32>(indexData.size()), static_cast<Uint32>(pr.indices->count), 0};
            if (mount) {
                const std::string_view group = pr.material->name ? pr.material->name : "";
                Material m{};
                m.maps = {defaultWhiteTex, defaultFlatNormalTex, defaultNeutralMrTex, defaultWhiteTex};
                if (group == "armor_screen") {
                    m.animation[1] = render::armor::Robot;
                    configureScreen(m, mount->center, atlasIndex);
                    // The SRF2 light budget has four area channels per vehicle.
                    if (mount->id < 4) {
                        auto &lamp = rig.localLights[mount->id];
                        lamp.nodeIndex = targetNodeIdx;
                        lamp.position = mount->center;
                        lamp.outward = mount->normal;
                        lamp.area = render::armor::Width * render::armor::Height;
                    }
                } else if (group == "armor_body") {
                    m.base = {1.f, 1.f, 1.f, 1.f};
                    m.animation = {0.f, 0.f, float(robotFinish(group)), -1.f};
                } else throw std::runtime_error("Invalid armor module material");
                draw.material = static_cast<Uint32>(materials.size());
                materials.push_back(m);
            } else {
                draw.material = firstMaterial + static_cast<Uint32>(pr.material - parsed->materials);
            }
            for (unsigned axisIndex = 0; axisIndex < 3; ++axisIndex) {
                float low = vertexData[base].position[axisIndex], high = low;
                for (size_t vertex = base + 1; vertex < vertexData.size(); ++vertex) {
                    low = std::min(low, vertexData[vertex].position[axisIndex]);
                    high = std::max(high, vertexData[vertex].position[axisIndex]);
                }
                draw.center[axisIndex] = (high + low) * .5f;
                draw.extent[axisIndex] = (high - low) * .5f + .0001f;
            }
            for (size_t j = 0; j < pr.indices->count; ++j) {
                auto local = cgltf_accessor_read_index(pr.indices, j);
                if (local >= pos->count) throw std::runtime_error("Invalid robot index");
                indexData.push_back(base + static_cast<Uint32>(local));
            }
            auto &mat = materials[draw.material];
            const auto role = mat.animation[1];
            if (role == 19.f) {
                // Link-local lateral glTF axis. Ray hits have positions but no UVs.
                mat.animation[2] = draw.center[2];
                // Exclude the 0.1 mm culling margin from the mechanical lamp width.
                const float halfWidth = std::max(draw.extent[2] - .0001f, 1.e-6f);
                mat.animation[3] = 1.f / halfWidth;
                rig.localLights[4].halfWidth = halfWidth;
            }
            if (role == 19.f || role == 20.f) mat.factors[3] = -1.f;
            if (mat.alphaBlend) targetNode.transparentDraws.push_back(draw);
            else targetNode.draws.push_back(draw);
            robot.triangleCount += draw.count / 3;

            if (role == 19.f || role == 20.f) {
                for (unsigned idx = draw.first; idx < draw.first + draw.count; idx += 3) {
                    const auto &a = vertexData[indexData[idx]].position;
                    const auto &b = vertexData[indexData[idx + 1]].position;
                    const auto &c = vertexData[indexData[idx + 2]].position;
                    const float vx = b[0] - a[0], vy = b[1] - a[1], vz = b[2] - a[2];
                    const float wx = c[0] - a[0], wy = c[1] - a[1], wz = c[2] - a[2];
                    const float area = .5f * std::hypot(vy * wz - vz * wy, vz * wx - vx * wz, vx * wy - vy * wx);
                    if (area <= 1e-8f) continue;
                    const float cx = (a[0] + b[0] + c[0]) / 3.f;
                    const float cy = (a[1] + b[1] + c[1]) / 3.f;
                    const float cz = (a[2] + b[2] + c[2]) / 3.f;
                    const unsigned channel = role == 19.f ? 4u : (cz < draw.center[2] ? 5u : 6u);
                    auto &l = rig.localLights[channel];
                    l.nodeIndex = targetNodeIdx;
                    l.area += area;
                    l.position[0] += area * cx;
                    l.position[1] += area * cy;
                    l.position[2] += area * cz;
                    for (unsigned axis = 0; axis < 3; ++axis)
                        l.outward[axis] += area * vertexData[indexData[idx]].normal[axis];
                }
            }

            if (trace && !mat.alphaBlend) {
                for (unsigned j = draw.first; j < draw.first + draw.count; j += 3) {
                    const auto *ids = &indexData[j];
                    const auto &a = vertexData[ids[0]], &b = vertexData[ids[1]], &c = vertexData[ids[2]];
                    targetNode.rayMesh.indices.insert(targetNode.rayMesh.indices.end(), ids, ids + 3);
                    HitSurface surface{{}, draw.material};
                    for (unsigned k = 0; k < 3; ++k)
                        surface.normal[k] = (a.normal[k] + b.normal[k] + c.normal[k]) / 3.f;
                    targetNode.rayMesh.surfaces.push_back(surface);
                }
                robot.rayTriangleCount += draw.count / 3;
            }
        }
    };

    std::function<void(cgltf_node *, int)> visitRobot = [&](cgltf_node *node, int parentIdx) {
        const bool hasName = node->name && node->name[0] != '\0';
        const std::string nodeName = hasName ? std::string(node->name) : "";
        // Unnamed mesh-only leaf nodes (created by KHR_mesh_quantization on branch links)
        // merge directly into their parent link so bone counts and root-link LEDs stay intact.
        if (!hasName && parentIdx >= 0 && node->children_count == 0) {
            if (auto *mesh = node->mesh) {
                float localMat[16], normalMat[9];
                cgltf_node_transform_local(node, localMat);
                if (!computeNormalMatrix(localMat, normalMat))
                    throw std::runtime_error("Degenerate robot mesh transform in " + id);
                const auto pIdx = static_cast<size_t>(parentIdx);
                appendMeshToNode(mesh, robot.nodes[rig.firstNode + pIdx], pIdx, true, localMat, normalMat);
            }
            return;
        }

        const int curIdx = static_cast<int>(robot.nodes.size() - rig.firstNode);
        if (curIdx >= int(MaxRobotBonesPerRobot)) throw std::runtime_error("Too many links in " + id);
        RobotNodeAsset rnode;
        rnode.name = nodeName;
        rnode.parent = parentIdx;
        std::array<float, 3> restT = node->has_translation
            ? std::array<float, 3>{node->translation[0], node->translation[1], node->translation[2]}
            : std::array<float, 3>{0.f, 0.f, 0.f};
        const bool hasLocalScaleOrRot =
            node->has_matrix || node->has_rotation ||
            (node->has_scale && (std::abs(node->scale[0] - 1.f) > 1e-4f ||
                                 std::abs(node->scale[1] - 1.f) > 1e-4f ||
                                 std::abs(node->scale[2] - 1.f) > 1e-4f));
        if (parentIdx >= 0 && hasName) {
            if (auto it = xmlPivots.find(nodeName); it != xmlPivots.end()) {
                const float dx = restT[0] - it->second[0];
                const float dy = restT[1] - it->second[1];
                const float dz = restT[2] - it->second[2];
                if (hasLocalScaleOrRot || (dx * dx + dy * dy + dz * dz) > 1e-7f) {
                    restT = it->second;
                }
            }
        }
        rnode.restTranslation = restT;
        bindNode(profile, slots, rnode);

        if (auto *mesh = node->mesh) {
            float localMat[16]{}, normalMat[9]{};
            cgltf_node_transform_local(node, localMat);
            if (parentIdx >= 0) {
                localMat[12] -= restT[0];
                localMat[13] -= restT[1];
                localMat[14] -= restT[2];
            }
            const bool applyMeshTransform =
                hasLocalScaleOrRot ||
                std::abs(localMat[12]) > 1e-7f || std::abs(localMat[13]) > 1e-7f || std::abs(localMat[14]) > 1e-7f;
            if (applyMeshTransform && !computeNormalMatrix(localMat, normalMat))
                throw std::runtime_error("Degenerate robot node transform: " + nodeName);
            appendMeshToNode(mesh, rnode, static_cast<size_t>(curIdx), applyMeshTransform, localMat, normalMat);
        }
        robot.nodes.push_back(std::move(rnode));
        for (size_t child = 0; child < node->children_count; ++child)
            visitRobot(node->children[child], curIdx);
    };
    if (scene->nodes_count != 1) throw std::runtime_error("Expected one robot root: " + name);
    visitRobot(scene->nodes[0], -1);
    if (readerTriangleCount == robot.triangleCount) throw std::runtime_error("No robot primitives: " + name);

    for (auto &l : rig.localLights) {
        if (l.area <= 1e-6f) continue;
        for (float &v : l.position) v /= l.area;
        for (float &v : l.outward) v /= l.area;
    }
    module.attach(profile, robot.nodes, rig.firstNode,
        [&](const render::armor::Mount &mount, size_t index, cgltf_mesh *mesh, const float *transform, const float *normals) {
            appendMeshToNode(mesh, robot.nodes[rig.firstNode + index], index, true, transform, normals, &mount);
        });
    rig.nodeCount = robot.nodes.size() - rig.firstNode;
    robot.profiles.emplace(id, rig);
    render::logMsg(render::LogLevel::Debug, "Loaded robot profile ", id, " links=", rig.nodeCount);
}
} // namespace

void RobotGpuAsset::load(IRenderDevice *device, IDeviceContext *context, const fs::path &root,
                         ITexture *atlas, const LoadProgressCallback &onProgress) {
    std::vector<fs::path> folders;
    if (fs::is_directory(root)) {
        for (const auto &p : fs::directory_iterator(root))
            if (fs::is_regular_file(p.path() / "robot.json")) folders.push_back(p.path());
        std::sort(folders.begin(), folders.end());
    }
    if (folders.empty()) return;
    if (onProgress) onProgress("load_vehicles", "splash.LoadingRobots", 74);
    render::armor::ModuleGeometry module(root.parent_path());
    textures.push_back(createSolidTexture(device, "Robot default white", 255, 255, 255, 255));
    textures.push_back(createSolidTexture(device, "Robot default flat normal", 128, 128, 255, 255));
    textures.push_back(createSolidTexture(device, "Robot default neutral mr", 255, 255, 255, 255));
    RobotReader reader{device, context, *this, deviceSupportsInlineRt(device), module, int(textures.size()), {}, {}, {}};
    textures.emplace_back(atlas);
    for (const auto &folder : folders) {
        const auto verts = reader.vertexData.size(), inds = reader.indexData.size();
        const auto nodes = robot.nodes.size(), mats = materials.size();
        const auto firstTexture = textures.size();
        const auto tris = robot.triangleCount, rays = robot.rayTriangleCount;
        try {
            reader.add(folder);
        } catch (const std::exception &error) {
            render::logMsg(render::LogLevel::Warn, "Skipping robot ", folder.u8string(), ": ", error.what());
            robot.nodes.resize(nodes);
            robot.triangleCount = tris;
            robot.rayTriangleCount = rays;
            materials.resize(mats);
            textures.resize(firstTexture);
            for (auto it = reader.cache.begin(); it != reader.cache.end();) {
                if (static_cast<size_t>(it->second) >= firstTexture) it = reader.cache.erase(it);
                else ++it;
            }
            reader.vertexData.resize(verts);
            reader.indexData.resize(inds);
        }
    }
    if (robot.profiles.empty()) return;
    vertexCount = static_cast<unsigned>(reader.vertexData.size());
    uploadGeometryBuffers(device, reader.vertexData, reader.indexData, reader.trace, vertices, indices);
    robot.loaded = true;
}

void VenueGpuAsset::load(IRenderDevice *device, IDeviceContext *context, const fs::path &file,
                         const LoadProgressCallback &onProgress) {
    if (file.empty() || !fs::is_regular_file(file)) return;
    if (onProgress) onProgress("load_venue", "splash.LoadingArenaAndProps", 30);

    const bool trace = deviceSupportsInlineRt(device);
    std::vector<Vertex> vertexData;
    std::vector<Uint32> indexData;
    std::map<std::pair<std::string, bool>, int> cache;

    const int defaultWhiteTex = static_cast<int>(textures.size());
    textures.push_back(createSolidTexture(device, "Venue default white", 255, 255, 255, 255));
    const int defaultFlatNormalTex = static_cast<int>(textures.size());
    textures.push_back(createSolidTexture(device, "Venue default flat normal", 128, 128, 255, 255));
    const int defaultNeutralMrTex = static_cast<int>(textures.size());
    textures.push_back(createSolidTexture(device, "Venue default neutral mr", 255, 255, 255, 255));

    auto loadTexForFile = [&](const cgltf_texture_view &view, bool srgb, int fallbackTexIdx) {
        const auto *img = resolveTextureImage(view.texture);
        if (!img)
            return fallbackTexIdx;
        if (img->uri) {
            const auto resolvedPath = resolveImageUriPath(file.parent_path().parent_path().parent_path(), file.parent_path(), img->uri);
            std::error_code ec;
            if (!fs::is_regular_file(resolvedPath, ec))
                return fallbackTexIdx;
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
        return fallbackTexIdx;
    };

    cgltf_options options{};
    options.file.read = render::asset_io::readGltfFile;
    cgltf_data *parsed = nullptr;
    auto name = file.u8string();
    if (cgltf_parse_file(&options, name.c_str(), &parsed) != cgltf_result_success)
        throw std::runtime_error("Cannot open venue GLB: " + name);
    std::unique_ptr<cgltf_data, decltype(&cgltf_free)> document(parsed, cgltf_free);
    requireEmbeddedGeometry(parsed);
    if (cgltf_load_buffers(&options, parsed, name.c_str()) != cgltf_result_success)
        throw std::runtime_error("Invalid venue GLB: " + name);
    decodeMeshoptBuffers(parsed);
    if (cgltf_validate(parsed) != cgltf_result_success)
        throw std::runtime_error("Invalid venue GLB: " + name);
    auto *scene = parsed->scene ? parsed->scene : parsed->scenes;
    if (!scene || !scene->nodes_count) throw std::runtime_error("Empty venue scene: " + name);

    for (size_t i = 0; i < parsed->materials_count; ++i) {
        const auto &src = parsed->materials[i];
        const auto &p = src.pbr_metallic_roughness;
        if (!src.has_pbr_metallic_roughness) throw std::runtime_error("Missing venue PBR material");
        Material m{};
        std::copy_n(p.base_color_factor, 4, m.base.begin());
        std::copy_n(src.emissive_factor, 3, m.emission.begin());
        m.emission[3] = src.has_emissive_strength ? src.emissive_strength.emissive_strength : 1.f;
        m.factors = {p.roughness_factor, p.metallic_factor, src.normal_texture.scale, 0.f};
        m.alphaBlend = src.alpha_mode == cgltf_alpha_mode_blend;
        if (!m.alphaBlend) m.base[3] = 1.f;
        m.maps = {loadTexForFile(p.base_color_texture, true, defaultWhiteTex),
                  loadTexForFile(src.normal_texture, false, defaultFlatNormalTex),
                  loadTexForFile(p.metallic_roughness_texture, false, defaultNeutralMrTex), 0};
        m.maps[3] = src.emissive_texture.texture ? loadTexForFile(src.emissive_texture, true, defaultWhiteTex) : m.maps[0];
        materials.push_back(m);
    }

    std::function<void(cgltf_node *)> visit = [&](cgltf_node *node) {
        for (size_t child = 0; child < node->children_count; ++child) visit(node->children[child]);
        auto *mesh = node->mesh;
        if (!mesh) return;
        float world[16]{}, normalMat[9]{};
        cgltf_node_transform_world(node, world);
        const bool applyTransform = node->parent || node->has_rotation || node->has_matrix || node->has_translation || node->has_scale;
        if (applyTransform && !computeNormalMatrix(world, normalMat))
            throw std::runtime_error("Degenerate venue node transform");
        for (size_t i = 0; i < mesh->primitives_count; ++i) {
            auto &pr = mesh->primitives[i];
            const std::string matName = pr.material && pr.material->name ? pr.material->name : "";
            auto pos = cgltf_find_accessor(&pr, cgltf_attribute_type_position, 0);
            auto normal = cgltf_find_accessor(&pr, cgltf_attribute_type_normal, 0);
            auto uv = cgltf_find_accessor(&pr, cgltf_attribute_type_texcoord, 0);
            if (!pos || !normal || !uv || !pr.indices || !pr.material ||
                pr.type != cgltf_primitive_type_triangles || pr.indices->count % 3)
                throw std::runtime_error("Incomplete venue triangle attributes");
            Uint32 base = static_cast<Uint32>(vertexData.size());
            vertexData.resize(base + pos->count);
            for (size_t j = 0; j < pos->count; ++j) {
                auto &v = vertexData[base + j];
                if (!cgltf_accessor_read_float(pos, j, v.position, 3) ||
                    !cgltf_accessor_read_float(normal, j, v.normal, 3) ||
                    !cgltf_accessor_read_float(uv, j, v.uv, 2))
                    throw std::runtime_error("Unreadable venue attributes");
                if (applyTransform) {
                    transformVertexAffine(v.position, v.normal, world, normalMat);
                }
            }
            Primitive draw{static_cast<Uint32>(indexData.size()), static_cast<Uint32>(pr.indices->count),
                           static_cast<Uint32>(pr.material - parsed->materials)};
            for (unsigned axisIndex = 0; axisIndex < 3; ++axisIndex) {
                float low = vertexData[base].position[axisIndex], high = low;
                for (size_t vertex = base + 1; vertex < vertexData.size(); ++vertex) {
                    low = std::min(low, vertexData[vertex].position[axisIndex]);
                    high = std::max(high, vertexData[vertex].position[axisIndex]);
                }
                draw.center[axisIndex] = (high + low) * .5f;
                draw.extent[axisIndex] = (high - low) * .5f + .0001f;
            }
            for (size_t j = 0; j < pr.indices->count; ++j) {
                auto local = cgltf_accessor_read_index(pr.indices, j);
                if (local >= pos->count) throw std::runtime_error("Invalid venue index");
                indexData.push_back(base + static_cast<Uint32>(local));
            }
            draw.venue = true;
            draw.visible = matName != "Venue lamp housings" && matName != "Broadcast ceiling panels";
            if (draw.visible) {
                (materials[draw.material].alphaBlend ? transparentDraws : draws).push_back(draw);
                venueTriangles += draw.count / 3;
            }
            if (trace && draw.visible && !materials[draw.material].alphaBlend) {
                auto &part = venueRayMesh;
                for (unsigned j = draw.first; j < indexData.size(); j += 3) {
                    const auto *ids = &indexData[j];
                    const auto &a = vertexData[ids[0]], &b = vertexData[ids[1]], &c = vertexData[ids[2]];
                    part.indices.insert(part.indices.end(), ids, ids + 3);
                    HitSurface surface{{}, draw.material};
                    for (unsigned k = 0; k < 3; ++k)
                        surface.normal[k] = (a.normal[k] + b.normal[k] + c.normal[k]) / 3.f;
                    part.surfaces.push_back(surface);
                }
                venueRayTriangles += draw.count / 3;
            }
        }
    };
    for (size_t index = 0; index < scene->nodes_count; ++index) visit(scene->nodes[index]);

    vertexCount = static_cast<unsigned>(vertexData.size());
    uploadGeometryBuffers(device, vertexData, indexData, trace, vertices, indices);
    loaded = vertexCount > 0;
    render::logMsg(render::LogLevel::Debug, "Loaded resident venue GLB: ", name,
                      " venue_tris=", venueTriangles);
}

SharedRenderAssets::SharedRenderAssets(IRenderDevice *device, IDeviceContext *context,
                                       const fs::path &initialArenaPath, const fs::path &robotRoot,
                                       const LoadProgressCallback &onProgress) {
    const auto arenaDir = initialArenaPath.parent_path();
    const auto arenasDir = arenaDir.parent_path();
    const auto assetsRoot = arenasDir.parent_path();

    const auto studio = assetsRoot / "environments" / "default_studio";
    const auto venueFile = studio / "stadium.glb";
    if (fs::is_regular_file(venueFile)) {
        venue.load(device, context, venueFile, onProgress);
    }

    const auto atlas = render::readBinary(assetsRoot / render::armor::Atlas);
    armorAtlas = loadImageFromMemory(device, context, render::armor::Atlas, atlas.data(), atlas.size(),
                                     false, false, &armorCoverage);
    robot.load(device, context, robotRoot, armorAtlas, onProgress);

    environment = loadImage(device, context, render::asset_io::environmentPath(arenaDir), false, true);
}
