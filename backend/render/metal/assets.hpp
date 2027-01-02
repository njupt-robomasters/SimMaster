#pragma once
#import <Metal/Metal.h>
#import <simd/simd.h>
#include "props_mjcf.hpp"
#include "frame_state.hpp"
#include "groups.hpp"
#include "dart_stickers.hpp"
#include <memory>

namespace render::armor { class ModuleGeometry; }

namespace render::metal {
using asset_io::Vertex;
struct Draw {
    uint32_t first = 0, count = 0, joint = 0;
    int role = 0, team = 0, slot = 0;
    simd_float4 color{}, emission{}, paint{};
    float roughness = 1.f, metallic = 0.f;
    std::string group;
    unsigned venueLayers = 0;
    float venueExposure = 0.f;
    bool transparent = false;
    id<MTLTexture> albedo, emissionMap;
};
struct Bone {
    std::string name;
    int parent = -1, jointIndex = -1;
    bool slide = false, hideInFpv = false;
    float jointScale = 1.f, restValue = 0.f;
    std::array<float, 3> axis{}, pivot{};
};
struct Model {
    id<MTLBuffer> vertices, indices;
    std::vector<Bone> bones;
    std::vector<Draw> draws;
    id<MTLTexture> atlas;
    size_t traceCount = 0;
};
struct Assets {
    id<MTLDevice> device;
    id<MTLCommandQueue> queue;
    id<MTLTexture> white, environment, armorAtlas;
    std::shared_ptr<armor::ModuleGeometry> armorModule;
    Model field, venue, perimeter;
    std::vector<Model> props;
    std::map<std::string, Model> robots;
    std::filesystem::path root;
    std::string arenaId, venueId;
    float arenaCenterX = 14.f, arenaCenterZ = -7.5f;
    float arenaHalfW = 14.f, arenaHalfD = 7.5f;
    mjcf::Assembly assembly;
    void load(const std::filesystem::path &path);
    void selectVenue(const std::string &requested);
    const Model *robot(const std::string &profile);
};
} // namespace render::metal
