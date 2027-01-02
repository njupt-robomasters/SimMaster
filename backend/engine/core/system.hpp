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
fs::path executablePath();
fs::path executableDir();

struct HostInterface {
    uint32_t address = 0, mask = 0;
    bool up = false, loopback = false, pointToPoint = false;
};
std::vector<HostInterface> hostInterfaces();

struct LanScope {
    string text = "0.0.0.0";
    uint32_t network = 0, mask = 0;
    bool loopback() const { return (network >> 24) == 127; }
    bool contains(uint32_t ip) const { return (ip & mask) == network; }
};
Strings lanAddresses(const LanScope &scope);
void atomicWrite(const fs::path &target, string_view bytes, std::optional<fs::perms> perms = std::nullopt);

struct FileBusy : std::runtime_error {
    using std::runtime_error::runtime_error;
};

class FileLock {
    intptr_t handle = -1;
public:
    explicit FileLock(const fs::path &file);
    FileLock(const FileLock &) = delete;
    ~FileLock();
};

struct ServerSettings {
    int port = 18740, lastPort = 18744;
    std::chrono::milliseconds idle{30000};
    LanScope lanScope;
    bool noAutoMount = false;
};

struct Options : ServerSettings {
    fs::path root = executableDir(), data, cache, logs, assets, qemu, render;
    std::set<string> origins;
    bool keepAlive = false, loopbackOnly = false, exitOnEof = false, allowLan = false, embedded = false;
    bool ephemeralSensors = false, isolated = false, dryRun = false, protocolRegistered = false;
    string token;
    bool canEnableLan() const { return !embedded && !loopbackOnly && !lanScope.loopback(); }
    explicit Options(const Strings &args, std::istream &input = std::cin);
};
} // namespace sm
