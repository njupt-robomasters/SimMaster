#pragma once
#include "livox.hpp"

namespace sm {
// Parallel ray queries own an immutable copy of the model and separate mjData.
// The HIL thread writes bounded state snapshots only at IMU sampling instants.
class Scanner {
    static constexpr unsigned mask = mjSTATE_QPOS | mjSTATE_QVEL | mjSTATE_MOCAP_POS | mjSTATE_MOCAP_QUAT;
    Model model;
    Data data;
    struct State {
        uint64_t stamp = 0;
        bool raySlice = false;
        bool sweep = false;
        std::vector<double> state, dimensions;
    };
    std::vector<int> proxies;
    std::array<State,32> queue;
    std::atomic<unsigned> head{0}, tail{0};
    struct Sensor { Mount mount; Vec imuOffset{}; Vec velocity{}; uint64_t last = 0; };
    std::vector<Sensor> sensors;
    uint64_t slice = 0;
    bool pendingSweep = false;
    void rays(const Sensor &sensor, Scan &scan);
public:
    const Json mounts;
    std::atomic<bool> enabled{false};
    explicit Scanner(const World &world);
    Scanner(const World &world, Json bindings);
    void sample(const World &world, uint64_t tick, uint64_t stamp);
    bool read(std::vector<Scan> &scans);
};
bool usableUnicastV4(const Address &address);
struct LidarRoute {
    Address local = loopback(), target = loopback();
    bool explicitLocal = false, requiresPairing = false;
    string distro, alias, interfaceName;
    Strings loopbackAliases;
    void open(const string &name, const string &requestedTarget, const string &requestedSource,
              const std::set<string> &paired, bool loopbackOnly, bool noAutoMount);
    void close(Log &log);
};
class Lidar {
    struct Device;
    std::vector<std::unique_ptr<Device>> devices;
    Log &log;
    std::shared_ptr<Scanner> scanner;
    std::mutex gate;
    std::deque<Scan> incoming;
    std::atomic<uint64_t> recent{0};
    std::atomic<double> noise{0};
    std::jthread worker;
    void loop(std::stop_token stop);
public:
    Lidar(Log &log, const LidarRoute &route, int port, bool ephemeral, const Json &mounts, std::shared_ptr<Scanner> source);
    ~Lidar();
    void setNoise(double mm) { noise = mm; }
    void submit(Scan scan);
    bool inUse() const { auto last = recent.load(); return last && last+5000000000 > nowNs(); }
    void status(Json &value);
};
} // namespace sm
