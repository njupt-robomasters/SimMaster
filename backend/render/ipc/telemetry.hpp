#pragma once
#include "host.hpp"

namespace render {

// Count submitted frames only. Do not include asset loading or tab suspension
// in a sample window. Unknown GPU measurements stay absent, never zero.
class FrameTelemetry {
    using Clock = std::chrono::steady_clock;
    Clock::time_point previous{}, window{};
    std::array<double, 240> intervals{};
    size_t count = 0;
    double workMs = 0;
  public:
    void finish(Clock::time_point start, IHostedRenderer &renderer, RpcChannel &rpc);
};
} // namespace render
