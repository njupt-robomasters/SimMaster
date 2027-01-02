#define CGLTF_IMPLEMENTATION
#include "arena_coordinate_frame.hpp"
#include "gltf_scene.hpp"
#include "armor.hpp"
#include "logger.hpp"
#include <algorithm>
#include <chrono>
#include <cmath>
#include <functional>
#include <limits>
#include <map>
#include <sstream>
#include <stdexcept>
#include <tuple>
#include <utility>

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

using LightClusters = std::map<std::tuple<int, int, int, unsigned>, ArmorEmitter>;

void collectPropLights(LightClusters &propLightClusters, const Material &material, const std::string &matName,
                       const Primitive &draw, const std::vector<Vertex> &vertexData, const std::vector<Uint32> &indexData,
                       float arenaCenterX) {
    for (unsigned j = draw.first; j < indexData.size(); j += 3) {
        const auto &a = vertexData[indexData[j]].position;
        const auto &b = vertexData[indexData[j + 1]].position;
        const auto &c = vertexData[indexData[j + 2]].position;
        const float area = triangleArea(a, b, c);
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
            float sign = material.animation[2] == 0 ? -1.f : 1.f;
            light.outward = {sign * .70710678f, 0, sign * .70710678f};
        } else if (matName.rfind("Prop LEDs white R", 0) == 0) {
            light.outward = {x > arenaCenterX ? -1.f : 1.f, 0, 0};
        }
        light.area += area;
        light.position[0] += area * x;
        light.position[1] += area * y;
        light.position[2] += area * z;
        for (unsigned k = 0; k < 3; ++k)
            light.radiance[k] = material.emission[k] * material.emission[3];
    }
}

void uploadLightGrid(ArenaAsset &arena, IRenderDevice *device) {
    std::vector<ArmorEmitter> lights;
    const auto rest = arena.propAssembly.transforms(PropState{});
    std::array<std::array<Uint32, 2>, LightGridW * LightGridH> cells{};
    for (unsigned z = 0; z < LightGridH; ++z)
        for (unsigned x = 0; x < LightGridW; ++x) {
            auto &cell = cells[z * LightGridW + x];
            cell[0] = static_cast<Uint32>(lights.size());
            const float cx = arena.arenaCenterX + LightGridOriginX + static_cast<float>(x) + 0.5f;
            const float cz = arena.arenaCenterZ + LightGridOriginZ + static_cast<float>(z) + 0.5f;
            for (const auto &source : arena.propLights) {
                auto location = source.position;
                const auto group = unsigned(source.animation[0]);
                if (arena.assembled && (group == OutpostRedGroup || group == OutpostBlueGroup ||
                                        group == OutpostFootGroup || group == OutpostFootGroup + 1)) {
                    const auto &pose = rest[group];
                    for (int row = 0; row < 3; ++row) {
                        location[row] = pose.data[row][3];
                        for (int col = 0; col < 3; ++col) location[row] += pose.data[row][col] * source.position[col];
                    }
                }
                const float dx = std::max(0.f, std::abs(location[0] - cx) - .5f);
                const float dz = std::max(0.f, std::abs(location[2] - cz) - .5f);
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
    structured(lights, "LED area light sources", arena.emitters);
    structured(cells, "LED cell ranges", arena.lightCells);
}

void buildLabFloor(ArenaAsset &arena, IRenderDevice *device, bool trace,
                   std::vector<Vertex> &vertexData, std::vector<Uint32> &indexData) {
    // Infinite anti-aliased flat ground (no 32m perimeter walls).
    // Vertex shader snaps XZ in 10m increments with the camera while fragment shader renders
    // analytically filtered fwidth() world-space 1m/5m grid lines + origin crosshairs.
    const int whiteTex = static_cast<int>(arena.textures.size());
    arena.textures.push_back(createSolidTexture(device, "Lab flat white", 255, 255, 255, 255));
    const int flatNormTex = static_cast<int>(arena.textures.size());
    arena.textures.push_back(createSolidTexture(device, "Lab flat normal", 128, 128, 255, 255));

    Material groundMat{};
    groundMat.base = {1.f, 1.f, 1.f, 1.f};
    groundMat.emission = {0.f, 0.f, 0.f, 0.f};
    groundMat.factors = {0.58f, 0.08f, 0.f, 0.f};
    groundMat.animation = {0.f, 18.f, 0.f, 0.f}; // 18 = procedural infinite anti-aliased lab grid
    groundMat.maps = {whiteTex, flatNormTex, whiteTex, whiteTex};
    const Uint32 matIdx = static_cast<Uint32>(arena.materials.size());
    arena.materials.push_back(groundMat);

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
    auto &rayPart = arena.rayMeshes[0];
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
    pr.center = {0.f, 0.f, 0.f};
    pr.extent = {1e6f, 1.f, 1e6f}; // Never frustum-cull infinite ground
    arena.draws.push_back(pr);

    arena.arenaHalfW = 16.f;
    arena.arenaHalfD = 16.f;
    arena.arenaCenterX = 0.f;
    arena.arenaCenterZ = 0.f;
    arena.floorBaseY = 0.f;
}

void findCourtPlanes(ArenaAsset &arena, const std::vector<Vertex> &vertexData, const std::vector<Uint32> &indexData) {
    // Sample the finished surface, including the replacement print meshes. The
    // broadest horizontal facets exclude narrow seams, vertical skirts and pads.
    float largest[2]{};
    for (const auto &part : arena.draws) {
        if (arena.materials[part.material].factors[3] != 2.f) continue;
        for (unsigned i = part.first; i < part.first + part.count; i += 3) {
            const auto &face = vertexData[indexData[i]];
            if (face.normal[1] < .99f) continue;
            const auto &a = face.position;
            const auto &b = vertexData[indexData[i + 1]].position;
            const auto &c = vertexData[indexData[i + 2]].position;
            const float area = std::abs((b[0] - a[0]) * (c[2] - a[2]) - (c[0] - a[0]) * (b[2] - a[2]));
            const unsigned side = a[2] + b[2] + c[2] > 3.f * arena.arenaCenterZ ? 1 : 0;
            if (area <= largest[side]) continue;
            largest[side] = area;
            const auto &n = face.normal;
            arena.courtPlanes[side] = {n[0], n[1], n[2], -(a[0] * n[0] + a[1] * n[1] + a[2] * n[2])};
        }
    }
}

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
    LightClusters propLightClusters;
    const bool trace = deviceSupportsInlineRt(device);
    TextureCache cache;

    float fieldMinX = std::numeric_limits<float>::max();
    float fieldMaxX = std::numeric_limits<float>::lowest();
    float fieldMinY = std::numeric_limits<float>::max();
    float fieldMinZ = std::numeric_limits<float>::max();
    float fieldMaxZ = std::numeric_limits<float>::lowest();

    auto append = [&](const fs::path &file, bool trackFieldBounds = false, bool castShadowAndRay = true) {
        const auto name = file.u8string();
        auto parsed = loadGltfDocument(name, "arena");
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
        const SceneTextures maps{device, context, textures, cache, root.parent_path().parent_path(), file};
        for (size_t i = 0; i < parsed->materials_count; ++i) {
            const auto &src = parsed->materials[i];
            if (!src.has_pbr_metallic_roughness) throw std::runtime_error("Missing PBR material");
            auto m = readPbrFactors(src, src.normal_texture.scale);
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
                if (trackFieldBounds && materialName == "Matte PVC court") m.factors[3] = 2.f;
                if (materialName.rfind("Tech core LED ", 0) == 0) m.factors[3] = -1.f;
            }
            maps.bind(m, src);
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
                const TriangleAttributes attributes{pr};
                if (!attributes.complete())
                    throw std::runtime_error("Incomplete arena triangle attributes");
                const bool floorPrint = matName.rfind("Floor markings ", 0) == 0 || matName == "Floor print undercoat";
                const auto base = static_cast<Uint32>(vertexData.size());
                const auto count = attributes.position->count;
                vertexData.resize(base + count);
                for (size_t j = 0; j < count; ++j) {
                    auto &v = vertexData[base + j];
                    if (!attributes.read(j, v, applyTransform ? world : nullptr, normalMat))
                        throw std::runtime_error("Unreadable arena attributes");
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
                fitPrimitiveBounds(draw, vertexData, base);
                for (size_t j = 0; j < pr.indices->count; j += 3) {
                    const auto i0 = cgltf_accessor_read_index(pr.indices, j);
                    const auto i1 = cgltf_accessor_read_index(pr.indices, j + 1);
                    const auto i2 = cgltf_accessor_read_index(pr.indices, j + 2);
                    if (i0 >= count || i1 >= count || i2 >= count)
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
                        if (role < 0 || role > render::armor::Outpost)
                            throw std::runtime_error("Invalid outpost light role: " + name);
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
                    (surfaceMaterial.alphaBlend ? transparentDraws : draws).push_back(draw);
                    const auto animation = surfaceMaterial.animation[0];
                    const bool opaque = !floorPrint && !surfaceMaterial.alphaBlend;
                    if (opaque && castShadowAndRay) {
                        if (animation >= 1.f) movingDraws.push_back(draw);
                        else shadowDraws.push_back(draw);
                    }
                    if (!screen && (matName.rfind("Prop LEDs ", 0) == 0 || matName.rfind("Tech core LED ", 0) == 0))
                        collectPropLights(propLightClusters, surfaceMaterial, matName, draw, vertexData, indexData, arenaCenterX);
                    if (trace && opaque && castShadowAndRay) {
                        for (unsigned j = draw.first; j < indexData.size(); j += 3)
                            appendRayTriangle(rayMeshes[static_cast<unsigned>(animation)], draw.material,
                                              vertexData, &indexData[j]);
                    }
                }
            }
        };
        for (size_t index = 0; index < scene->nodes_count; ++index) visit(scene->nodes[index], -1, "");
    };

    report("load_field", "splash.LoadingArenaAndProps", 20);
    if (arenaId == "lab_flat") {
        buildLabFloor(*this, device, trace, vertexData, indexData);
    } else {
        append(path, true);
        const auto perimeter = root / "perimeter.glb";
        if (fs::is_regular_file(perimeter)) {
            append(perimeter, false, false);
            render::logMsg(render::LogLevel::Debug, "Loaded perimeter: ", arenaId);
        }
    }

    if (sm::coords::isKnownArenaId(arenaId)) {
        const auto frame = sm::coords::getArenaCoordinateFrame(arenaId);
        arenaHalfW = frame.halfWidthX;
        arenaHalfD = frame.halfDepthY;
        arenaCenterX = frame.centerYUp[0];
        arenaCenterZ = frame.centerYUp[2];
        floorBaseY = assembled ? -0.265f : (arenaId == "lab_flat" ? 0.f : (std::isfinite(fieldMinY) ? (fieldMinY - 0.04f) : -0.05f));
    } else if (fieldMaxX > fieldMinX && fieldMaxZ > fieldMinZ) {
        arenaHalfW = std::max(2.5f, (fieldMaxX - fieldMinX) * 0.5f);
        arenaHalfD = std::max(2.5f, (fieldMaxZ - fieldMinZ) * 0.5f);
        arenaCenterX = (fieldMinX + fieldMaxX) * 0.5f;
        arenaCenterZ = (fieldMinZ + fieldMaxZ) * 0.5f;
        floorBaseY = std::isfinite(fieldMinY) ? (fieldMinY - 0.04f) : -0.05f;
    }

    if (assembled) {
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
    }

    if (assembled) mountStickers(*this, device, context, root, vertexData, indexData);

    propLights.reserve(propLightClusters.size());
    for (auto &[key, light] : propLightClusters) {
        (void)key;
        if (light.area <= 0) continue;
        for (float &coordinate : light.position) coordinate /= light.area;
        propLights.push_back(light);
    }

    findCourtPlanes(*this, vertexData, indexData);

    auto byMaterial = [](const Primitive &a, const Primitive &b) {
        return a.material != b.material ? a.material < b.material : a.first < b.first;
    };
    std::sort(draws.begin(), draws.end(), byMaterial);
    std::sort(shadowDraws.begin(), shadowDraws.end(), byMaterial);
    std::sort(movingDraws.begin(), movingDraws.end(), byMaterial);
    std::sort(cutoutDraws.begin(), cutoutDraws.end(), byMaterial);

    const auto uploadStarted = std::chrono::steady_clock::now();
    report("upload_gpu", "splash.CompilingShadersAndLighting", 79);
    vertexCount = static_cast<unsigned>(vertexData.size());
    uploadGeometryBuffers(device, vertexData, indexData, trace, vertices, indices);
    uploadLightGrid(*this, device);

    totalTriangles = 0;
    for (const auto &list : {&draws, &transparentDraws})
        for (const auto &draw : *list) totalTriangles += draw.count / 3;
    totalTriangles += shared.robot.robot.triangleCount;
    totalRayTriangles = 0;
    for (const auto &rm : rayMeshes) totalRayTriangles += rm.surfaces.size();
    totalRayTriangles += shared.robot.robot.rayTriangleCount;

    const auto done = std::chrono::steady_clock::now();
    render::logMsg(render::LogLevel::Info, "arena=", arenaId, " assembled=", assembled,
                      " bounds=", arenaHalfW, "x", arenaHalfD,
                      " scene_triangles=", totalTriangles,
                      " ray_triangles=", totalRayTriangles, " materials=", materials.size(),
                      " glb_ms=", std::chrono::duration<double, std::milli>(uploadStarted - started).count(),
                      " upload_ms=", std::chrono::duration<double, std::milli>(done - uploadStarted).count(),
                      " asset_ms=", std::chrono::duration<double, std::milli>(done - started).count());
}
