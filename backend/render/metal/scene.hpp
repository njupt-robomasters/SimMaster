#pragma once
#include "assets.hpp"
#include "host.hpp"
#include <array>
#include <vector>

namespace render::metal {

struct Constants {
    simd_float4 eye, right, up, forward;
    simd_float4 grade, white, dimensions, lighting;
    simd_float4 arenaCenter; // centerX, centerZ, halfW, halfD
};

// Reused per-frame prop & robot pose scratch shared across shadow, main, and sensor passes.
struct SceneScratch {
    std::array<mjcf::Pose, PropTransformCount> propPoses{};
    std::vector<const Model *> robotModels;
    std::vector<std::vector<simd_float4x4>> robotBones;
};

Constants cameraConstants(const CameraState &camera, const ViewSettings &settings, const Surface &output,
                          bool sensor, bool hasVenue, const Assets &assets);
void prepareSceneScratch(Assets &assets, const FrameState &frame, SceneScratch &scratch);
void encodeScene(id<MTLRenderCommandEncoder> encoder, Assets &assets, const FrameState &frame,
                 const SceneScratch &scratch, const IndustrialView *view,
                 id<MTLRenderPipelineState> glass = nil, id<MTLDepthStencilState> translucent = nil);
// A slot is reused only once its command buffer has completed. Both cameras
// read the same instance data, with independent shutter and projection.
struct Projectiles {
    id<MTLBuffer> resting, flying;
    uint32_t restingRevision = 0;
    double clockOriginSec = -1.0;
    void prepare(id<MTLDevice> device, const FrameState &frame);
    void draw(id<MTLRenderCommandEncoder> encoder, const FrameState &frame, id<MTLDepthStencilState> translucent);
};

} // namespace render::metal
