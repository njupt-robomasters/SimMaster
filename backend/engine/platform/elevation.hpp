#pragma once
#include "core/base.hpp"

namespace sm::platform {
struct ElevationPlan {
    Strings primary;
    Strings fallback;
    bool fallbackOnMissingPolkitAgent = false;
};

ElevationPlan resolveElevationPlan(const fs::path &executable);
} // namespace sm::platform
