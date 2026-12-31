#pragma once
#include "base.hpp"

namespace sm {
#ifdef _WIN32
constexpr auto osName = "windows";
inline string exe(string name) { return name + ".exe"; }
#elif defined(__APPLE__)
constexpr auto osName = "macos";
inline string exe(string name) { return name; }
#else
constexpr auto osName = "linux";
inline string exe(string name) { return name; }
#endif

int processId();
bool stdinClosed();
string randomToken(size_t bytes = 32);
bool equalSecret(string_view a, string_view b);
std::array<uint8_t, 20> sha1(View bytes);
string userName();
Strings arguments(int argc, char **argv);
fs::path executableDir();
Strings lanAddresses();
void atomicWrite(const fs::path &target, string_view bytes);

class FileLock {
    intptr_t handle = -1;
public:
    explicit FileLock(const fs::path &file);
    FileLock(const FileLock &) = delete;
    ~FileLock();
};

struct Options {
    fs::path root = executableDir(), data, cache, logs, assets, qemu, render;
    std::set<string> origins;
    int port = -1;
    std::chrono::milliseconds idle{30000};
    bool keepAlive = false, loopbackOnly = false, exitOnEof = false, allowLan = false, embedded = false;
    bool ephemeralSensors = false, noAutoMount = false;
    string token;
    explicit Options(const Strings &args);
};
} // namespace sm
