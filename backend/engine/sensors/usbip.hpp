#pragma once
#include "usbip_cli.hpp"
#include "core/process.hpp"
#include "core/socket.hpp"

namespace sm::usbip {
inline constexpr auto camera = "1-1", serial = "1-2";
inline bool serialBus(string_view bus) {
    return bus.size() == 3 && bus.starts_with("1-") && bus[2] >= '2' && bus[2] <= '8';
}
inline constexpr auto vhci = "/sys/devices/platform/vhci_hcd.0";
inline constexpr auto sysDevices = "/sys/bus/usb/devices";
inline constexpr int defaultPort = 3241;

enum class Action { Attach, Detach, DetachBus, Status, Distros };
struct Options {
    Action action = Action::Attach;
    string host, bus, protocol, link, user, distro;
    std::set<string> buses;
    std::map<string, Strings> symlinks;
    std::map<int, string> detachPorts; // local rhport -> expected mount ID for automatic cleanup
    fs::path state;
    Strings unlink;
    int port = defaultPort;
    bool reverse = false, replace = false, json = false;
};
struct Port {
    string hub;
    int state = 0, speed = 0;
    string device, local;
    bool idle() const { return state == 4 && local == "0-0"; }
};
struct Node {
    string name;
    int index;
};
struct Discovery {
    string vidPid;
    Strings nodes;
};
struct Imported { uint32_t device; int speed; };
struct LinuxReadiness {
    bool vhciAvailable = false;
    bool isRoot = false;
    bool wslInterop = false;
    bool noNewPrivs = false;
    bool passwordlessSudo = false;
    bool pkexecAvailable = false;
    bool graphicalSession = false;
    bool polkitAgentRunning = false;
};

using Ports = std::map<int, Port>;
using Devices = std::map<string, string>; // USB/IP bus ID -> protocol
using Ready = std::function<void(int)>;
using Save = std::function<void(const Json &)>;
using Read = std::function<void(std::span<uint8_t>)>;
using Write = std::function<void(View)>;
using WslCommand = std::function<string(const Strings &, std::chrono::milliseconds, const Child::Output &)>;

// Only the guest owns Linux descriptors and sysfs. Keep the transaction and
// its ownership checks shared by native Linux, WSL2 and the offline fixture.
struct Guest {
    virtual ~Guest() = default;
    virtual Ports ports() = 0;
    virtual bool present(const string &local) = 0;
    virtual void loadModules(const Strings &modules) = 0;
    virtual int attach(const Options &, const std::set<int> &avoid, const Ready &) = 0;
    virtual void detach(int port) = 0;
    virtual Discovery discover(const string &local, const string &protocol) = 0;
    virtual string access(const Strings &nodes, const string &user) = 0;
    virtual void link(const string &path, const string &target) = 0;
    virtual bool unlink(const string &path, const string &target) = 0;
    virtual void addLoopbackAlias(const string &cidr) {
        (void)cidr;
        throw std::runtime_error("仅 Linux 支持回环地址配置");
    }
    virtual void removeLoopbackAlias(const string &cidr) {
        (void)cidr;
        throw std::runtime_error("仅 Linux 支持回环地址配置");
    }
    virtual void pause(std::chrono::milliseconds delay) { std::this_thread::sleep_for(delay); }
    virtual Clock::time_point now() const { return Clock::now(); }
};

Options parse(const Strings &args);
void validateLoopbackCidr(const string &cidr);
void validateLoopbackCidrs(const Strings &cidrs);
void applyLoopbackAliases(Guest &guest, const Strings &cidrs, bool add);
Json execute(const Strings &args, const Ready &ready = {}, bool closing = false);
Json transact(Guest &, const Options &, const Devices &, Json &ports, const Save &, const Ready &);
Strings parseDistros(string text);
Strings hosts(const string &host, bool wsl, bool mirrored, string_view routes);
std::pair<string, uint16_t> reverseEndpoint(const string &expected, const std::function<string(const string &, int)> &route);
bool allowedPeer(const string &expected, const string &peer);
bool validLocalId(string_view value);
int decimal(string_view value, int otherwise = -1);
Ports parsePorts(string_view text);
int freePort(const Ports &ports, int speed, const std::set<int> &avoid);
Strings modulesFor(const Devices &devices);
string findTool(const string &name, const std::function<bool(const string &)> &exists);
void validateLink(const string &path);
bool validTarget(const string &target);
Strings linkPaths(const string &base, size_t count);
Strings sortedNodes(std::vector<Node> entries, const string &protocol);
string usbfsPath(const string &bus, const string &device);
Devices listDevices(const Read &, const Write &);
Imported importDevice(const string &bus, const Read &, const Write &);
Socket connect(asio::io_context &, const string &host, int port, std::chrono::milliseconds timeout);
Imported importSocket(Socket &, const string &bus);
Devices queryDevices(const string &host, int port);
bool evaluateLinuxReadiness(const LinuxReadiness &readiness, bool needElevation = true);
std::unique_ptr<Guest> nativeGuest();
std::unique_ptr<Guest> makeWslGuest(WslCommand command);
std::unique_ptr<Guest> wslGuest(const string &distro);
Json elevated(const Strings &args, const Ready &, bool closing);
#ifdef __linux__
LinuxReadiness probeLinuxReadiness(const fs::path &executable);
int serveSession(Guest &guest, const fs::path &state, const string &user);
class Session {
    struct Process;
    std::unique_ptr<Process> process;
    fs::path state;
    std::function<Strings()> launcher, fallbackLauncher;
    bool blocked = false;
    Clock::time_point blockedAt{};
    void ensureStarted(std::chrono::milliseconds authTimeout);
public:
    explicit Session(fs::path state, std::function<Strings()> launcher = {},
                     std::function<Strings()> fallbackLauncher = {});
    ~Session();
    void allowRetry(Clock::time_point requestedAt = Clock::now());
    Json request(const Strings &args, const Ready &ready = {}, bool closing = false);
    void loopback(const Strings &cidrs, bool add, bool closing = false);
    void shutdown();
};
#endif
Strings nativeHosts(const string &host);
} // namespace sm::usbip
