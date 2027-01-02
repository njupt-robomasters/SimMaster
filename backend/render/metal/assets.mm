#include "assets.hpp"
#include "arena_coordinate_frame.hpp"
#include "floor_print_geometry.hpp"
#include <CommonCrypto/CommonDigest.h>
#include "robot_manifest.hpp"
#include "heat_strip.hpp"
#include "robot_rubber.hpp"
#include "logger.hpp"
#define CGLTF_IMPLEMENTATION
#include "armor_geometry.hpp"
#define STB_IMAGE_IMPLEMENTATION
#define STBI_NO_STDIO
#define STBI_ONLY_PNG
#define STBI_ONLY_JPEG
#define STBI_ONLY_HDR
#include <stb_image.h>
#include <webp/decode.h>
#include <algorithm>
#include <set>

namespace render::metal {
namespace fs = std::filesystem;
using namespace render::asset_io;
using rig::field;
using rig::readManifest;
using rig::packageFile;
namespace {

id<MTLTexture> upload(Assets &a, const void *rgba, int width, int height, MTLPixelFormat format) {
    auto *d = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:format width:width height:height mipmapped:YES];
    d.usage = MTLTextureUsageShaderRead;
    d.storageMode = MTLStorageModeShared;
    auto image = [a.device newTextureWithDescriptor:d];
    if (!image) throw std::runtime_error("Metal texture allocation failed");
    [image replaceRegion:MTLRegionMake2D(0, 0, width, height) mipmapLevel:0 withBytes:rgba
         bytesPerRow:width * (format == MTLPixelFormatRGBA16Float ? 8 : 4)];
    if (image.mipmapLevelCount > 1) {
        auto command = [a.queue commandBuffer];
        auto blit = [command blitCommandEncoder];
        [blit generateMipmapsForTexture:image];
        [blit endEncoding];
        [command commit];
    }
    return image;
}

id<MTLTexture> image(Assets &a, const uint8_t *src, size_t length, bool srgb = true) {
    int w, h;
    const bool webp = WebPGetInfo(src, length, &w, &h);
    if ((!webp && !stbi_info_from_memory(src, int(length), &w, &h, nullptr)) ||
        w <= 0 || h <= 0 || uint64_t(w) * h > 64u * 1024u * 1024u)
        throw std::runtime_error("Invalid texture dimensions");
    std::unique_ptr<uint8_t, void(*)(void*)> pixels(
        webp ? WebPDecodeRGBA(src, length, &w, &h) : stbi_load_from_memory(src, int(length), &w, &h, nullptr, 4),
        webp ? &WebPFree : &stbi_image_free);
    if (!pixels) throw std::runtime_error("Texture decode failed");
    return upload(a, pixels.get(), w, h, srgb ? MTLPixelFormatRGBA8Unorm_sRGB : MTLPixelFormatRGBA8Unorm);
}

id<MTLTexture> radiance(Assets &a, const fs::path &path) {
    const auto bytes = readBinary(path);
    int w, h;
    if (bytes.size() > INT_MAX || !stbi_is_hdr_from_memory(bytes.data(), int(bytes.size())) ||
        !stbi_info_from_memory(bytes.data(), int(bytes.size()), &w, &h, nullptr) ||
        w <= 0 || h <= 0 || uint64_t(w) * h > 16u * 1024u * 1024u)
        throw std::runtime_error("Invalid environment HDR");
    std::unique_ptr<float, decltype(&stbi_image_free)> pixels(
        stbi_loadf_from_memory(bytes.data(), int(bytes.size()), &w, &h, nullptr, 4), &stbi_image_free);
    if (!pixels) throw std::runtime_error("Cannot decode environment HDR");
    // Keep linear radiance above 1.0. Metal can filter and generate mips for half-float probes.
    std::vector<simd_half4> probe(size_t(w) * h);
    for (size_t i = 0; i < probe.size(); ++i) {
        for (int k = 0; k < 4; ++k) probe[i][k] = std::min(pixels.get()[4*i+k], 65504.f);
    }
    return upload(a, probe.data(), w, h, MTLPixelFormatRGBA16Float);
}

struct Loader {
    Assets &assets;
    Model output;
    fs::path file;
    std::vector<Vertex> vertices;
    std::vector<uint32_t> indices;
    std::map<const cgltf_image *, id<MTLTexture>> textures;
    std::map<std::string, Draw> deckMaterials;
    json::Value profile, materials, deck;
    bool exactIndexMatch = false;
    std::vector<FloorPrintPatchBounds> deckBounds;
    std::map<std::string, std::array<float, 3>> pivots;
    bool outpost = false, isVenue = false;

    explicit Loader(Assets &a) : assets(a) {}

    id<MTLTexture> texture(const cgltf_texture *tex) {
        auto img = resolveTextureImage(tex);
        if (isVenue && tex && !img) throw std::runtime_error("Missing venue image: " + file.string());
        if (!img) return assets.white;
        auto &cached = textures[img];
        if (cached) return cached;
        if (img->buffer_view) {
            cached = image(assets, cgltf_buffer_view_data(img->buffer_view), img->buffer_view->size);
        } else if (img->uri) {
            const auto path = resolveImageUriPath(isVenue ? file.parent_path() : assets.root, file.parent_path(), img->uri);
            if (!profile.isNull() && !isAssetPath(file.parent_path().parent_path(), path))
                throw std::runtime_error("Robot texture outside package");
            const auto data = readBinary(path);
            cached = image(assets, data.data(), data.size());
        } else throw std::runtime_error("Invalid texture");
        return cached;
    }

    Draw surface(const cgltf_material *mat, unsigned bone, int rotor) {
        Draw d;
        d.albedo = assets.white;
        d.color = {.25f, .25f, .25f, 1.f};
        d.joint = bone;
        if (!mat) return d;
        const auto &p = mat->pbr_metallic_roughness;
        for (int k = 0; k < 4; ++k) d.color[k] = p.base_color_factor[k];
        for (int k = 0; k < 3; ++k) d.emission[k] = mat->emissive_factor[k];
        d.emission.w = mat->has_emissive_strength ? mat->emissive_strength.emissive_strength : 1.f;
        d.roughness = p.roughness_factor;
        d.metallic = p.metallic_factor;
        if (p.base_color_texture.texture) d.albedo = texture(p.base_color_texture.texture);
        const std::string name = mat->name ? mat->name : "";
        if (isVenue) {
            d.venueExposure = venueAlbedoScale(name);
            d.emissionMap = texture(mat->emissive_texture.texture);
            d.transparent = mat->alpha_mode == cgltf_alpha_mode_blend;
            return d;
        }
        d.group = field(field(field(materials, "materials"), name.c_str()), "materialGroup").asString();
        if (!profile.isNull()) {
            if (const auto *rubber = rig::robotRubber(d.group)) {
                d.albedo = assets.white;
                d.color = {(*rubber)[0], (*rubber)[1], (*rubber)[2], 1.f};
                d.emission = {};
                d.roughness = rig::rubberRoughness;
                d.metallic = 0.f;
            }
        }
        if (mat->extras.data && profile.isNull()) {
            auto e = json::parse(mat->extras.data);
            d.joint = unsigned(field(e, "joint").asInt());
            d.role = field(e, "lightRole").asInt();
            d.team = std::clamp(field(e, "team").asInt(), 0, 1);
            d.slot = std::clamp(field(e, "slot").asInt(), 0, 36);
            if (outpost) d.joint = rotor > 0 ? OutpostRedGroup : OutpostFootGroup;
            if (d.joint >= PropTransformCount) throw std::runtime_error("Invalid prop joint");
        }
        if (name.find("Perimeter filtered") == 0) d.group = "net";
        if (!deck.isNull()) deckMaterials[name] = d;
        return d;
    }

    void loadNode(cgltf_node *node, int parent, int rotor) {
        const std::string name = node->name ? node->name : "";
        if (name == "rotor_armor") rotor = 1;
        else if (name == "static_base") rotor = 0;
        float transform[16]{}, normals[9]{};
        int current = parent;
        if (profile.isNull()) cgltf_node_transform_world(node, transform);
        else {
            cgltf_node_transform_local(node, transform);
            if (!name.empty() || parent < 0 || node->children_count) {
                Bone bone;
                bone.name = name;
                bone.parent = parent;
                rig::bindNode(profile, materials, bone);
                if (parent >= 0) {
                    const auto pivot = pivots.find(name);
                    for (unsigned k = 0; k < 3; ++k) {
                        bone.pivot[k] = pivot == pivots.end() ? transform[12+k] : pivot->second[k];
                        transform[12+k] -= bone.pivot[k];
                    }
                }
                current = int(output.bones.size());
                output.bones.push_back(bone);
            }
        }
        if (node->mesh) {
            if (!computeNormalMatrix(transform, normals)) throw std::runtime_error("Invalid GLB transform");
            loadMesh(node->mesh, unsigned(std::max(current, 0)), rotor, transform, normals, false,
                     isVenue ? venueLayers(node) : 0);
        }
        for (size_t i = 0; i < node->children_count; ++i) loadNode(node->children[i], current, rotor);
    }

    void loadMesh(cgltf_mesh *mesh, unsigned bone, int rotor, const float *transform, const float *normals,
                  bool module, unsigned layers = 0) {
        for (size_t i = 0; i < mesh->primitives_count; ++i) {
            auto &p = mesh->primitives[i];
            const std::string material = p.material && p.material->name ? p.material->name : "";
            if (isVenue && (!p.material || !p.material->has_pbr_metallic_roughness))
                throw std::runtime_error("Missing venue PBR material");
            if (p.type != cgltf_primitive_type_triangles || !p.indices) throw std::runtime_error("Expected indexed triangles");
            auto pos = cgltf_find_accessor(&p, cgltf_attribute_type_position, 0);
            auto normal = cgltf_find_accessor(&p, cgltf_attribute_type_normal, 0);
            auto uv = cgltf_find_accessor(&p, cgltf_attribute_type_texcoord, 0);
            if (!pos || !normal) throw std::runtime_error("Missing positions or normals");
            Draw d = surface(p.material, bone, rotor);
            d.venueLayers = layers;
            if (module) {
                d.group = p.material && p.material->name ? p.material->name : "";
                if (d.group == "armor_screen") d.role = armor::Robot;
                else if (d.group != "armor_body" && d.group != "health_bar" && d.group != "aux_led" && d.group != "led_housing")
                    throw std::runtime_error("Invalid shared robot material");
            }
            if (d.role == armor::Robot || d.role == armor::Base || d.role == armor::Outpost) {
                if (!uv) throw std::runtime_error("Missing armor UVs");
                d.albedo = assets.white;
                d.color = {armor::Black[0], armor::Black[1], armor::Black[2], 1.f};
                d.roughness = .9f;
                d.metallic = 0.f;
                output.atlas = assets.armorAtlas;
            }
            const auto base = vertices.size();
            vertices.resize(base + pos->count);
            for (size_t j = 0; j < pos->count; ++j) {
                auto &v = vertices[base + j];
                if (!cgltf_accessor_read_float(pos, j, v.position, 3) ||
                    !cgltf_accessor_read_float(normal, j, v.normal, 3) ||
                    (uv && !cgltf_accessor_read_float(uv, j, v.uv, 2)))
                    throw std::runtime_error("Invalid GLB attributes");
                transformVertexAffine(v.position, v.normal, transform, normals);
            }
            if (d.group == "health_bar" && module) {
                const auto &led = field(field(profile, "mounts"), "rearLed");
                if (field(led, "inverted").asBool()) {
                    for (size_t j = base; j < vertices.size(); ++j) vertices[j].uv[0] = 1.f - vertices[j].uv[0];
                }
            } else if (d.group == "health_bar" && pos->count) {
                // The physical light strip follows the link-local lateral axis.
                // Compute its span once, independent of chassis and texture size.
                auto begin = vertices.begin() + base;
                auto [lo, hi] = std::minmax_element(begin, vertices.end(),
                    [](const Vertex &a, const Vertex &b) { return a.position[2] < b.position[2]; });
                const float width = std::max(1.e-6f, hi->position[2] - lo->position[2]);
                for (auto it = begin; it != vertices.end(); ++it) {
                    it->uv[0] = (it->position[2] - lo->position[2]) / width;
                    it->uv[1] = .5f;
                }
            }
            d.first = uint32_t(indices.size());
            const auto &remove = field(field(deck, "remove"), material.c_str()).asArray();
            size_t range = 0;
            for (size_t k = 0; k + 2 < p.indices->count; k += 3) {
                if (exactIndexMatch) {
                    while (range < remove.size()) {
                        const auto &pair = remove[range].asArray();
                        if (pair.size() != 2) throw std::runtime_error("Invalid deck range");
                        if (k / 3 < size_t(pair[0].asInt() + pair[1].asInt())) break;
                        ++range;
                    }
                    if (range < remove.size() && k / 3 >= size_t(remove[range].asArray()[0].asInt())) continue;
                }
                uint32_t face[3];
                for (size_t j = 0; j < 3; ++j) {
                    const auto idx = cgltf_accessor_read_index(p.indices, k + j);
                    if (idx >= pos->count) throw std::runtime_error("Invalid GLB index");
                    face[j] = uint32_t(base + idx);
                }
                if (!exactIndexMatch && !remove.empty() && (material == "Floor markings white" ||
                    overlapsFloorPrint(deckBounds, vertices[face[0]].position,
                        vertices[face[1]].position, vertices[face[2]].position))) continue;
                indices.insert(indices.end(), face, face + 3);
            }
            d.count = uint32_t(indices.size()) - d.first;
            if (!d.count) continue;
            output.draws.push_back(d);
            if (outpost) {
                ++d.joint;
                d.team = 1;
                output.draws.push_back(d);
            }
        }
    }

    void dartStickersForProp() {
        const auto path = file.parent_path().parent_path() / "stickers" / (outpost ? outpostDart : baseDart);
        const auto data = readBinary(path);
        Draw d;
        d.group = "dart";
        d.color = {1,1,1,1};
        d.roughness = .68f;
        d.albedo = image(assets, data.data(), data.size());
        for (const auto &s : dartStickers) {
            if ((s.joint >= OutpostFootGroup) != outpost) continue;
            d.joint = s.joint;
            d.first = uint32_t(indices.size());
            d.count = 6;
            appendDartSticker(s, vertices, indices);
            output.draws.push_back(d);
        }
    }

    static std::string sha256Hex(const void *data, size_t size) {
        unsigned char digest[CC_SHA256_DIGEST_LENGTH];
        CC_SHA256(data, CC_LONG(size), digest);
        constexpr char hex[] = "0123456789abcdef";
        std::string hash;
        hash.reserve(64);
        for (const auto byte : digest) {
            hash.push_back(hex[byte >> 4]);
            hash.push_back(hex[byte & 15]);
        }
        return hash;
    }

    void patches() {
        const auto png = readBinary(file.parent_path() / "floor-print.png");
        const auto expectedAtlas = field(deck, "atlas").asString();
        if (!expectedAtlas.empty() && sha256Hex(png.data(), png.size()) != expectedAtlas)
            throw std::runtime_error("Floor print atlas SHA-256 mismatch");
        output.atlas = image(assets, png.data(), png.size(), false);
        const float scale = float(field(deck, "pixelsPerMetre").asDouble());
        const float width = float(output.atlas.width), height = float(output.atlas.height);
        for (const auto &patch : field(deck, "patches").asArray()) {
            auto d = deckMaterials.at(field(patch, "material").asString());
            const auto &plane = field(patch, "plane").asArray(), &offset = field(patch, "offset").asArray();
            if (plane.size() != 3 || offset.size() != 2) throw std::runtime_error("Invalid floor patch");
            const float nx = plane[0].asDouble(), nz = plane[1].asDouble(), pd = plane[2].asDouble();
            const float invLen = 1.f / std::sqrt(nx * nx + 1.f + nz * nz);
            const float nrm[3] = {nx * invLen, invLen, nz * invLen};
            d.paint = {scale / width, scale / height, float(offset[0].asDouble()) / width, float(offset[1].asDouble()) / height};
            d.first = uint32_t(indices.size());
            for (const auto &v : field(patch, "vertices").asArray()) {
                const auto &xz = v.asArray();
                if (xz.size() != 2) throw std::runtime_error("Invalid floor coordinate");
                const float x = xz[0].asDouble(), z = xz[1].asDouble();
                indices.push_back(uint32_t(vertices.size()));
                vertices.push_back({{x, pd - nx*x - nz*z, z}, {nrm[0], nrm[1], nrm[2]}, {x*1.4f, z*1.4f}});
            }
            d.count = uint32_t(indices.size()) - d.first;
            output.draws.push_back(d);
        }
    }

    Model load(const fs::path &path) {
        file = path;
        output.atlas = assets.white;
        if (path.filename() == "field.glb" && fs::is_regular_file(path.parent_path() / "floor-print.json")) {
            deck = readManifest(path.parent_path() / "floor-print.json");
            if (field(deck, "version").asInt() != 1)
                throw std::runtime_error("Unsupported floor-print.json version");
        }
        outpost = profile.isNull() && path.filename() == "outpost.glb";
        cgltf_options options{};
        options.file.read = readGltfFile;
        cgltf_data *parsed = nullptr;
        if (cgltf_parse_file(&options, file.c_str(), &parsed) != cgltf_result_success)
            throw std::runtime_error("Cannot parse " + file.string());
        std::unique_ptr<cgltf_data, decltype(&cgltf_free)> guard(parsed, cgltf_free);
        requireEmbeddedGeometry(parsed);
        if (!deck.isNull()) {
            if (!parsed->bin || !parsed->file_data) throw std::runtime_error("Missing field geometry");
            const auto size = static_cast<const char *>(parsed->bin) - static_cast<const char *>(parsed->file_data)
                            + parsed->bin_size;
            exactIndexMatch = sha256Hex(parsed->file_data, size) == field(deck, "field").asString();
            if (!exactIndexMatch) {
                for (const auto &patch : field(deck, "patches").asArray())
                    deckBounds.push_back(floorPatchBounds(field(patch, "plane").asArray(), field(patch, "vertices").asArray()));
            }
        }
        if (cgltf_load_buffers(&options, parsed, file.c_str()) != cgltf_result_success)
            throw std::runtime_error("Cannot load " + file.string());
        decodeMeshoptBuffers(parsed);
        if (cgltf_validate(parsed) != cgltf_result_success || !parsed->scenes_count)
            throw std::runtime_error("Invalid GLB " + file.string());
        const bool prop = path.parent_path().filename() == "props";
        if (profile.isNull() && !assets.assembly.stepSha256.empty() && (prop || path.filename() == "field.glb")) {
            const auto extras = json::parse(parsed->asset.extras.data ? parsed->asset.extras.data : "{}");
            if (field(extras, "stepSha256").asString() != assets.assembly.stepSha256)
                throw std::runtime_error("Mismatched field/prop STEP source: " + path.string());
        }
        auto scene = parsed->scene ? parsed->scene : parsed->scenes;
        for (size_t i = 0; i < scene->nodes_count; ++i) loadNode(scene->nodes[i], -1, -1);
        if (!profile.isNull()) {
            assets.armorModule->attach(profile, output.bones, 0,
                [&](const armor::Mount &, size_t bone, cgltf_mesh *mesh, const float *transform, const float *normals) {
                    loadMesh(mesh, unsigned(bone), -1, transform, normals, true);
                });
            rig::addHeatStrip(profile, output.bones, 0, vertices, indices,
                [&](size_t bone, uint32_t, uint32_t first, const rig::Axis &, float) {
                    auto lamp = surface(nullptr, unsigned(bone), -1);
                    lamp.first = first;
                    lamp.count = uint32_t(indices.size()) - first;
                    lamp.role = rig::HeatRole;
                    output.draws.push_back(lamp);
                });
        } else if (outpost || file.filename() == "base.glb") dartStickersForProp();
        // Append floor patches before computing traceCount so Metal RT BVH includes the PVC floor deck.
        if (!deck.isNull()) patches();
        output.traceCount = indices.size() / 3;
        if (vertices.empty() || indices.empty()) throw std::runtime_error("Empty GLB " + file.string());
        output.vertices = [assets.device newBufferWithBytes:vertices.data() length:vertices.size() * sizeof(Vertex) options:MTLResourceStorageModeShared];
        output.indices = [assets.device newBufferWithBytes:indices.data() length:indices.size() * sizeof(uint32_t) options:MTLResourceStorageModeShared];
        if (!output.vertices || !output.indices) throw std::runtime_error("Metal mesh allocation failed");
        return std::move(output);
    }
};
} // namespace

void Assets::load(const fs::path &path) {
    const auto dir = path.parent_path();
    root = dir.parent_path().parent_path();
    arenaId = dir.filename().string();
    const auto frame = sm::coords::getArenaCoordinateFrame(arenaId);
    arenaCenterX = frame.centerYUp[0];
    arenaCenterZ = frame.centerYUp[2];
    arenaHalfW = frame.halfWidthX;
    arenaHalfD = frame.halfDepthY;
    if (!white) {
        const uint8_t rgba[] = {255, 255, 255, 255};
        white = upload(*this, rgba, 1, 1, MTLPixelFormatRGBA8Unorm_sRGB);
    }
    if (!armorAtlas) {
        const auto png = readBinary(root / armor::Atlas);
        armorAtlas = image(*this, png.data(), png.size(), false);
        armorModule = std::make_shared<armor::ModuleGeometry>(root);
    }
    const auto physics = dir / "physics/props.xml";
    assembly = fs::is_regular_file(physics) ? mjcf::load(physics) : mjcf::Assembly{};
    field = Loader(*this).load(path);
    perimeter = {};
    if (fs::is_regular_file(dir / "perimeter.glb")) perimeter = Loader(*this).load(dir / "perimeter.glb");
    props.clear();
    if (!assembly.stepSha256.empty()) {
        for (const auto &name : {"base", "energy", "core", "station", "outpost"})
            props.push_back(Loader(*this).load(dir / "props" / (std::string(name) + ".glb")));
    }
}

void Assets::selectVenue(const std::string &requested) {
    const auto id = effectiveVenue(arenaId, requested);
    if (venueId == id) return;
    const auto files = venueFiles(root, id);
    Loader loader(*this);
    loader.isVenue = true;
    Model next = files.geometry.empty() ? Model{} : loader.load(files.geometry);
    environment = radiance(*this, files.environment);
    venue = std::move(next);
    venueId = id;
}

const Model *Assets::robot(const std::string &id) {
    if (auto it = robots.find(id); it != robots.end()) return &it->second;
    const auto folder = root / "robots" / id;
    if (!fs::is_regular_file(folder / "robot.json")) return nullptr;
    Loader loader(*this);
    loader.profile = readManifest(packageFile(folder, "robot.json"));
    if (rig::field(loader.profile, "profileId").asString() != id) throw std::runtime_error("Unexpected robot package");
    loader.materials = readManifest(packageFile(folder, rig::field(loader.profile, "materialsPath").asString()));
    loader.pivots = rig::readRobotXmlPivots(folder, loader.profile);
    return &robots.emplace(id, loader.load(packageFile(folder, rig::field(loader.profile, "visualPath").asString()))).first->second;
}
} // namespace render::metal
