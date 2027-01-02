#pragma once
#include "livox.hpp"

namespace sm {
// Parallel ray queries own an immutable copy of the model and separate mjData.
// The HIL thread publishes a lock-free triple-buffer latest-state snapshot on
// every physics step; the LiDAR thread reads it on a strict real-time wall clock.
class Scanner {
    static constexpr unsigned mask = mjSTATE_QPOS | mjSTATE_QVEL | mjSTATE_MOCAP_POS | mjSTATE_MOCAP_QUAT;
    static constexpr unsigned kHasNew = 4u;
    static constexpr size_t kHistorySize = 20;
    Model model;
    Data data;
    struct Snapshot {
        uint64_t simNs = 0;
        uint64_t wallNs = 0;
        std::vector<double> state, dimensions;
    };
    std::vector<int> proxies;
    std::array<Snapshot, 3> slots;
    unsigned writeIdx = 0;
    unsigned readIdx = 1;
    std::atomic<unsigned> sharedSlot{2u};
    bool hasSnapshot = false;
    struct Sensor { Mount mount; Vec imuOffset{}; Vec velocity{}; uint64_t lastWallNs = 0; };
    std::vector<Sensor> sensors;
    struct ClockSample { uint64_t wallNs = 0; uint64_t simNs = 0; };
    std::array<ClockSample, kHistorySize> history{};
    size_t historyCount = 0;
    size_t historyHead = 0;
    uint64_t lastSimNs = 0;
    uint64_t lastSimAdvanceWallNs = 0;
    double rtfEstimate = 1.0;
    bool hasRtfSample = false;
    uint64_t slice = 0;
    uint64_t readCount = 0;
    const Snapshot *acquireLatest();
    double estimateRtf(uint64_t wallStampNs, uint64_t simNs, bool &simReset);
    void rays(const Sensor &sensor, Scan &scan);
public:
    const Json mounts;
    std::atomic<bool> enabled{false};
    explicit Scanner(const World &world);
    Scanner(const World &world, Json bindings);
    void sample(const World &world, uint64_t tick, uint64_t stamp);
    bool readImu(std::vector<Scan> &scans, uint64_t wallStampNs);
    void castRays(std::vector<Scan> &scans, bool endOfSweep);
    bool read(std::vector<Scan> &scans, uint64_t wallStampNs, bool withRays, bool endOfSweep);
    bool read(std::vector<Scan> &scans);
};
bool usableUnicastV4(const Address &address);
class Mounts;
struct LidarRoute {
    Address local = loopback(), target = loopback();
    bool explicitLocal = false, requiresPairing = false;
    string distro, alias, interfaceName;
    Strings loopbackAliases;
    void open(const string &name, const string &requestedTarget, const string &requestedSource,
              const std::set<string> &paired, bool loopbackOnly, bool noAutoMount, Mounts &mounts);
    void close(Log &log, Mounts &mounts);
};
class Lidar {
    struct Device;
    std::vector<std::unique_ptr<Device>> devices;
    Log &log;
    std::shared_ptr<Scanner> scanner;
    std::mutex gate;
    std::vector<std::optional<Scan>> latestIncoming;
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
