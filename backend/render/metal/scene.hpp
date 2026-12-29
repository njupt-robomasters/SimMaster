#pragma once
#include "assets.hpp"
#include "host.hpp"

namespace render::metal {

struct Constants {
    simd_float4 eye, right, up, forward;
    simd_float4 grade, white, dimensions;
};
Constants cameraConstants(const CameraState &camera, const PanelState &settings, const Surface &output, bool sensor);
void encodeScene(id<MTLRenderCommandEncoder> encoder, Assets &assets, const FrameState &frame,
                 const PanelState &settings, bool shadowMap, const std::string &hidden);
void encodeProjectiles(id<MTLRenderCommandEncoder> encoder, Assets &assets, const FrameState &frame);

} // namespace render::metal
