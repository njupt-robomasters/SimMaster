#include "platform/elevation.hpp"
#include "platform/wsl/elevation.hpp"
#include <cstdlib>
#include <unistd.h>

namespace sm::platform {
namespace {
bool hasEnv(const char *name) {
    const char *value = std::getenv(name);
    return value && *value;
}
} // namespace

ElevationPlan resolveElevationPlan(const fs::path &executable) {
    if (auto plan = wsl::tryElevationPlan(executable)) return *plan;
    const string exe = utf8(executable);
    if ((hasEnv("DISPLAY") || hasEnv("WAYLAND_DISPLAY")) && ::access("/usr/bin/pkexec", X_OK) == 0) {
        Strings fallback;
        if (::access("/usr/bin/sudo", X_OK) == 0) fallback = {"/usr/bin/sudo", "-n", exe, "usbip"};
        const bool canFallback = !fallback.empty();
        return {
            {"/usr/bin/pkexec", exe, "usbip"},
            std::move(fallback),
            canFallback,
        };
    }
    return {
        {"/usr/bin/sudo", "-n", exe, "usbip"},
        {},
        false,
    };
}
} // namespace sm::platform
