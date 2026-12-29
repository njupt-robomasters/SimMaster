#pragma once
#import <Metal/Metal.h>
#import <simd/simd.h>
#include "props_mjcf.hpp"
#include "frame_state.hpp"
#include "groups.hpp"

namespace render::metal {
struct Vertex {
    float pos[3], normal[3], uv[2];
};
struct Draw {
    uint32_t first = 0, count = 0, joint = 0;
    int role = 0, team = 0, slot = 0;
    simd_float4 color{}, emission{}, paint{};
    float roughness = 1.f, metallic = 0.f;
    std::string group;
    id<MTLTexture> albedo;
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
    id<MTLTexture> white, environment;
    Model field, venue, perimeter;
    std::vector<Model> props;
    std::map<std::string, Model> robots;
    std::filesystem::path root;
    mjcf::Assembly assembly;
    void load(const std::filesystem::path &path);
    const Model *robot(const std::string &profile);
};
} // namespace render::metal
