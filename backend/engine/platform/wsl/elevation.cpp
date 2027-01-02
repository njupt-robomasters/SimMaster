#include "platform/wsl/elevation.hpp"
#include <cstdlib>
#include <sys/stat.h>
#include <sys/utsname.h>
#include <unistd.h>

namespace sm::platform::wsl {
namespace {
constexpr std::array<const char *, 2> kFallbackWslPaths{
    "/mnt/c/Windows/System32/wsl.exe",
    "/mnt/c/Program Files/WSL/wsl.exe",
};

bool validDistroName(string_view name) {
    if (name.empty() || name.size() > 255 || name.front() == '-') return false;
    for (unsigned char ch : name) {
        if (ch < 32 || ch == 127) return false;
    }
    return true;
}

string findWslExecutable(const string &pathEnv, const std::function<bool(const string &)> &isExecutable) {
    if (!pathEnv.empty()) {
        for (const auto &dir : split(pathEnv, ':')) {
            if (dir.empty()) continue;
            string candidate = dir.back() == '/' ? dir + "wsl.exe" : dir + "/wsl.exe";
            if (isExecutable(candidate)) return candidate;
        }
    }
    for (const char *fallback : kFallbackWslPaths) {
        string candidate(fallback);
        if (isExecutable(candidate)) return candidate;
    }
    return {};
}
} // namespace

Probe defaultProbe() {
    return {
        [](const char *name) -> string {
            const char *value = std::getenv(name);
            return value ? string(value) : string{};
        },
        []() -> string {
            struct utsname info{};
            return ::uname(&info) == 0 ? string(info.release) : string{};
        },
        [](const string &path) -> bool {
            if (path.empty()) return false;
            struct stat st{};
            return ::stat(path.c_str(), &st) == 0 && S_ISSOCK(st.st_mode);
        },
        [](const string &path) -> bool {
            return !path.empty() && ::access(path.c_str(), X_OK) == 0;
        },
    };
}

std::optional<ElevationPlan> tryElevationPlan(const fs::path &executable, const Probe &probe) {
    const string exe = utf8(executable);
    if (exe.empty()) return std::nullopt;
    const auto fallback = (!probe.getEnv || !probe.kernelRelease || !probe.isInteropSocket || !probe.isExecutable)
        ? std::optional<Probe>(defaultProbe()) : std::nullopt;
    const auto &getEnv = probe.getEnv ? probe.getEnv : fallback->getEnv;
    const auto &kernelRelease = probe.kernelRelease ? probe.kernelRelease : fallback->kernelRelease;
    const auto &isInteropSocket = probe.isInteropSocket ? probe.isInteropSocket : fallback->isInteropSocket;
    const auto &isExecutable = probe.isExecutable ? probe.isExecutable : fallback->isExecutable;

    if (lower(kernelRelease()).find("microsoft") == string::npos) return std::nullopt;
    const string interop = getEnv("WSL_INTEROP");
    if (interop.empty() || !isInteropSocket(interop)) return std::nullopt;
    const string distro = getEnv("WSL_DISTRO_NAME");
    if (!validDistroName(distro)) return std::nullopt;
    const string wslExe = findWslExecutable(getEnv("PATH"), isExecutable);
    if (wslExe.empty()) return std::nullopt;

    return ElevationPlan{
        {wslExe, "-d", distro, "-u", "root", "--exec", exe, "usbip"},
        {},
        false,
    };
}
} // namespace sm::platform::wsl
