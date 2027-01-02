#pragma once
#include "platform/elevation.hpp"

namespace sm::platform::wsl {
struct Probe {
    std::function<string(const char *)> getEnv;
    std::function<string()> kernelRelease;
    std::function<bool(const string &)> isInteropSocket;
    std::function<bool(const string &)> isExecutable;
};

Probe defaultProbe();
std::optional<ElevationPlan> tryElevationPlan(const fs::path &executable, const Probe &probe = defaultProbe());
} // namespace sm::platform::wsl
