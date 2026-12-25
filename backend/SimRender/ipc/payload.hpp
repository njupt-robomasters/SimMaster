#pragma once
#include "session_common.hpp"
#include "json.hpp"
#include <functional>

namespace simrender {

std::vector<RobotRenderState> parseRobotsJson(const json::Value &params);
void parsePackedActiveProjectiles(const json::Value *arr, std::vector<ProjectileRenderState> &out);
void parseRestingSlots(const json::Value *arr, const std::function<void(unsigned, ProjectileRenderState)> &store);
void parsePackedDebugLines(const json::Value *arr, std::vector<DebugIndicatorLine> &out);
json::Value shmDescriptor(const platform::SharedFramebuffer &shm, uint32_t seq);

} // namespace simrender
