#pragma once
#include "assets.hpp"
#include "host.hpp"

namespace render::metal {

struct Constants {
    simd_float4 eye, right, up, forward;
    simd_float4 grade, white, dimensions, lighting;
};
Constants cameraConstants(const CameraState &camera, const ViewSettings &settings, const Surface &output, bool sensor);
void encodeScene(id<MTLRenderCommandEncoder> encoder, Assets &assets, const FrameState &frame,
                 const ViewSettings &settings, bool shadowMap, const std::string &hidden,
                 id<MTLRenderPipelineState> glass = nil, id<MTLDepthStencilState> translucent = nil);
// A slot is reused only once its command buffer has completed. Both cameras
// read the same instance data, with independent shutter and projection.
struct Projectiles {
    id<MTLBuffer> resting, flying;
    uint32_t restingRevision = 0;
    void prepare(id<MTLDevice> device, const FrameState &frame);
    void draw(id<MTLRenderCommandEncoder> encoder, const FrameState &frame, id<MTLDepthStencilState> translucent);
};

} // namespace render::metal
