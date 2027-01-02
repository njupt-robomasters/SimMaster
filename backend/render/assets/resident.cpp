#include "gltf_scene.hpp"
#include "logger.hpp"
#include "armor_geometry.hpp"
#include "heat_strip.hpp"
#include "robot_rubber.hpp"
#include <algorithm>
#include <cmath>
#include <functional>
#include <stdexcept>
#include <utility>

using namespace Diligent;
namespace fs = std::filesystem;

using namespace render::asset_io;

namespace {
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
    TextureCache cache;
    void add(const fs::path &folder);
    void collectStripLights(RobotRig &rig, const Primitive &draw, float role, size_t targetNodeIdx) const;
    Material armorMaterial(const cgltf_material &source, const render::armor::Mount &mount,
                           RobotRig &rig, size_t targetNodeIdx) const;
    static constexpr int defaultWhiteTex = 0, defaultFlatNormalTex = 1, defaultNeutralMrTex = 2;
};

void RobotReader::collectStripLights(RobotRig &rig, const Primitive &draw, float role, size_t targetNodeIdx) const {
    for (unsigned idx = draw.first; idx < draw.first + draw.count; idx += 3) {
        const auto &a = vertexData[indexData[idx]].position;
        const auto &b = vertexData[indexData[idx + 1]].position;
        const auto &c = vertexData[indexData[idx + 2]].position;
        const float area = triangleArea(a, b, c);
        if (area <= 1e-8f) continue;
        const float cx = (a[0] + b[0] + c[0]) / 3.f;
        const float cy = (a[1] + b[1] + c[1]) / 3.f;
        const float cz = (a[2] + b[2] + c[2]) / 3.f;
        const auto &axis = rig.localLights[4].lateral;
        const float side = axis[0] * (cx - draw.center[0]) + axis[1] * (cy - draw.center[1]) + axis[2] * (cz - draw.center[2]);
        const unsigned channel = role == 19.f ? 4u : (side < 0.f ? 5u : 6u);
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

Material RobotReader::armorMaterial(const cgltf_material &source, const render::armor::Mount &mount,
                                    RobotRig &rig, size_t targetNodeIdx) const {
    const std::string_view group = source.name ? source.name : "";
    auto m = readPbrFactors(source, 0.f);
    m.maps = {defaultWhiteTex, defaultFlatNormalTex, defaultNeutralMrTex, defaultWhiteTex};
    if (group == "armor_screen") {
        m.animation[1] = render::armor::Robot;
        configureScreen(m, mount.center, atlasIndex);
        // The SRF2 light budget has four area channels per vehicle.
        if (mount.id < 4) {
            auto &lamp = rig.localLights[mount.id];
            lamp.nodeIndex = targetNodeIdx;
            lamp.position = mount.center;
            lamp.outward = mount.normal;
            lamp.area = render::armor::Width * render::armor::Height;
        }
    } else if (group == "health_bar" || group == "aux_led") {
        m.animation[1] = group == "health_bar" ? 19.f : 20.f;
        auto &lateral = rig.localLights[4].lateral;
        lateral = mount.right;
        if (mount.inverted) for (float &v : lateral) v = -v;
    } else if (group != "armor_body" && group != "led_housing") {
        throw std::runtime_error("Invalid shared robot material");
    }
    return m;
}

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

    const SceneTextures maps{device, context, textures, cache, folder.parent_path().parent_path(), file, &folder};
    const auto name = file.u8string();
    auto parsed = loadGltfDocument(name, "robot");
    auto *scene = parsed->scene ? parsed->scene : parsed->scenes;
    if (!scene || !scene->nodes_count) throw std::runtime_error("Empty robot scene: " + name);
    const auto xmlPivots = readRobotXmlPivots(folder, profile);

    for (size_t i = 0; i < parsed->materials_count; ++i) {
        const auto &src = parsed->materials[i];
        if (!src.has_pbr_metallic_roughness) throw std::runtime_error("Missing robot PBR material");
        auto m = readPbrFactors(src, src.normal_texture.texture ? src.normal_texture.scale : 0.f);
        const std::string matName = src.name ? src.name : "";
        const auto *slot = field(slots, "materials").find(matName);
        if (!slot) throw std::runtime_error("Missing robot material: " + matName);
        const auto &group = field(*slot, "materialGroup").asString();
        if (group == "health_bar") m.animation[1] = 19.f;
        else if (group == "aux_led") m.animation[1] = 20.f;
        maps.bind(m, src, defaultWhiteTex, defaultFlatNormalTex, defaultNeutralMrTex);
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
            const TriangleAttributes attributes{pr};
            if (!attributes.complete(true))
                throw std::runtime_error("Incomplete robot triangle attributes in " + targetName);
            const auto base = static_cast<Uint32>(vertexData.size());
            const auto count = attributes.position->count;
            vertexData.resize(base + count);
            for (size_t j = 0; j < count; ++j) {
                auto &v = vertexData[base + j];
                if (!attributes.read(j, v, applyLocalTransform ? localMat : nullptr, normalMat))
                    throw std::runtime_error("Unreadable robot attributes in " + targetName);
            }
            Primitive draw{static_cast<Uint32>(indexData.size()), static_cast<Uint32>(pr.indices->count), 0};
            if (mount) {
                auto m = armorMaterial(*pr.material, *mount, rig, targetNodeIdx);
                draw.material = static_cast<Uint32>(materials.size());
                materials.push_back(m);
            } else {
                draw.material = firstMaterial + static_cast<Uint32>(pr.material - parsed->materials);
            }
            fitPrimitiveBounds(draw, vertexData, base);
            for (size_t j = 0; j < pr.indices->count; ++j) {
                auto local = cgltf_accessor_read_index(pr.indices, j);
                if (local >= count) throw std::runtime_error("Invalid robot index");
                indexData.push_back(base + static_cast<Uint32>(local));
            }
            auto &mat = materials[draw.material];
            const auto role = mat.animation[1];
            if (role == 19.f) {
                // Ray hits carry local positions only. Store the lateral axis and projected
                // span of this diffuser so arbitrary mount rotations match the Web UVs.
                auto &strip = rig.localLights[4];
                const auto &axis = strip.lateral;
                std::copy_n(axis.begin(), 3, mat.emission.begin());
                float low = 1e9f, high = -1e9f;
                for (size_t j = 0; j < count; ++j) {
                    const auto &p = vertexData[base + j].position;
                    const float coordinate = p[0]*axis[0] + p[1]*axis[1] + p[2]*axis[2];
                    low = std::min(low, coordinate);
                    high = std::max(high, coordinate);
                }
                strip.halfWidth = std::max((high-low) * .5f, 1.e-6f);
                mat.animation[2] = (high+low) * .5f;
                mat.animation[3] = 1.f / strip.halfWidth;
            }
            if (role == 19.f || role == 20.f) mat.factors[3] = -1.f;
            if (mat.alphaBlend) targetNode.transparentDraws.push_back(draw);
            else targetNode.draws.push_back(draw);
            robot.triangleCount += draw.count / 3;

            if (role == 19.f || role == 20.f) collectStripLights(rig, draw, role, targetNodeIdx);

            if (trace && !mat.alphaBlend) {
                for (unsigned j = draw.first; j < draw.first + draw.count; j += 3)
                    appendRayTriangle(targetNode.rayMesh, draw.material, vertexData, &indexData[j]);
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

    module.attach(profile, robot.nodes, rig.firstNode,
        [&](const render::armor::Mount &mount, size_t index, cgltf_mesh *mesh, const float *transform, const float *normals) {
            appendMeshToNode(mesh, robot.nodes[rig.firstNode + index], index, true, transform, normals, &mount);
        });
    // Armor channels 0..3 hold direct centroids. Only the rear lights accumulate triangle areas.
    for (size_t channel = 4; channel < rig.localLights.size(); ++channel) {
        auto &l = rig.localLights[channel];
        if (l.area <= 1e-6f) continue;
        for (float &v : l.position) v /= l.area;
        for (float &v : l.outward) v /= l.area;
    }
    addHeatStrip(profile, robot.nodes, rig.firstNode, vertexData, indexData,
        [&](size_t bone, Uint32 base, Uint32 first, const Axis &axis, float start) {
            Material m{};
            m.maps = {defaultWhiteTex, defaultFlatNormalTex, defaultNeutralMrTex, defaultWhiteTex};
            m.base = {.014f, .016f, .021f, 1.f};
            m.factors = {.3f, 0.f, 0.f, -1.f};
            m.animation = {0.f, float(HeatRole), start, 1.f / HeatLength};
            m.emission = {axis[0], axis[1], axis[2], 3.2f};
            Primitive draw{first, Uint32(indexData.size()) - first, Uint32(materials.size())};
            materials.push_back(m);
            fitPrimitiveBounds(draw, vertexData, base);
            auto &node = robot.nodes[bone];
            node.draws.push_back(draw);
            robot.triangleCount += draw.count / 3;
            if (trace) {
                for (unsigned j = first; j < first + draw.count; j += 3)
                    appendRayTriangle(node.rayMesh, draw.material, vertexData, &indexData[j]);
                robot.rayTriangleCount += draw.count / 3;
            }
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
    TextureCache cache;

    const int defaultWhiteTex = static_cast<int>(textures.size());
    textures.push_back(createSolidTexture(device, "Venue default white", 255, 255, 255, 255));
    const int defaultFlatNormalTex = static_cast<int>(textures.size());
    textures.push_back(createSolidTexture(device, "Venue default flat normal", 128, 128, 255, 255));
    const int defaultNeutralMrTex = static_cast<int>(textures.size());
    textures.push_back(createSolidTexture(device, "Venue default neutral mr", 255, 255, 255, 255));

    const SceneTextures maps{device, context, textures, cache, file.parent_path().parent_path().parent_path(), file};
    const auto name = file.u8string();
    auto parsed = loadGltfDocument(name, "venue");
    auto *scene = parsed->scene ? parsed->scene : parsed->scenes;
    if (!scene || !scene->nodes_count) throw std::runtime_error("Empty venue scene: " + name);

    for (size_t i = 0; i < parsed->materials_count; ++i) {
        const auto &src = parsed->materials[i];
        if (!src.has_pbr_metallic_roughness) throw std::runtime_error("Missing venue PBR material");
        auto m = readPbrFactors(src, src.normal_texture.scale);
        maps.bind(m, src, defaultWhiteTex, defaultFlatNormalTex, defaultNeutralMrTex);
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
            const TriangleAttributes attributes{pr};
            if (!attributes.complete())
                throw std::runtime_error("Incomplete venue triangle attributes");
            const auto base = static_cast<Uint32>(vertexData.size());
            const auto count = attributes.position->count;
            vertexData.resize(base + count);
            for (size_t j = 0; j < count; ++j) {
                auto &v = vertexData[base + j];
                if (!attributes.read(j, v, applyTransform ? world : nullptr, normalMat))
                    throw std::runtime_error("Unreadable venue attributes");
            }
            Primitive draw{static_cast<Uint32>(indexData.size()), static_cast<Uint32>(pr.indices->count),
                           static_cast<Uint32>(pr.material - parsed->materials)};
            fitPrimitiveBounds(draw, vertexData, base);
            for (size_t j = 0; j < pr.indices->count; ++j) {
                auto local = cgltf_accessor_read_index(pr.indices, j);
                if (local >= count) throw std::runtime_error("Invalid venue index");
                indexData.push_back(base + static_cast<Uint32>(local));
            }
            draw.venue = true;
            draw.visible = matName != "Venue lamp housings" && matName != "Broadcast ceiling panels";
            if (draw.visible) {
                (materials[draw.material].alphaBlend ? transparentDraws : draws).push_back(draw);
                venueTriangles += draw.count / 3;
            }
            if (trace && draw.visible && !materials[draw.material].alphaBlend) {
                for (unsigned j = draw.first; j < indexData.size(); j += 3)
                    appendRayTriangle(venueRayMesh, draw.material, vertexData, &indexData[j]);
                venueRayTriangles += draw.count / 3;
            }
        }
    };
    for (size_t index = 0; index < scene->nodes_count; ++index) visit(scene->nodes[index]);

    std::sort(draws.begin(), draws.end(), [](const Primitive &a, const Primitive &b) {
        return a.material != b.material ? a.material < b.material : a.first < b.first;
    });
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
