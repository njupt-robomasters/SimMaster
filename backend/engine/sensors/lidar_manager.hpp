#pragma once
#include "lidar.hpp"
#include "mount.hpp"
#include "sensor_config.hpp"

namespace sm {
class LidarController {
    const Options &opts;
    Log &log;
    Mounts &mounts;
    std::mutex &gate;
    LidarRoute route;
    bool routeOpen = false;
    std::shared_ptr<Lidar> lidar;
    std::shared_ptr<Scanner> activeSource;
    Json activeMounts;
    bool enabled = false;
    string targetHost, sourceHost, lastError;
    int destinationPort = 0;
public:
    LidarController(const Options &opts, Log &log, Mounts &mounts, std::mutex &gate)
        : opts(opts), log(log), mounts(mounts), gate(gate) {}

    void setEnabled(bool next) { enabled = next; }
    bool isEnabled() const { return enabled; }
    bool active() const { return bool(lidar); }
    bool hasRoute() const { return routeOpen; }
    bool inUse() const { return lidar && lidar->inUse(); }
    bool needsRebind(const std::shared_ptr<Scanner> &desiredSource, const Json &desiredMounts) const {
        return lidar && (activeSource != desiredSource || activeMounts != desiredMounts);
    }
    const string &activeTarget() const { return targetHost; }
    const string &activeSourceIp() const { return sourceHost; }
    int activePort() const { return destinationPort; }
    const string &error() const { return lastError; }
    void clearError() { lastError.clear(); }
    void setError(string message) { lastError = std::move(message); }

    void stopWorker();
    void stop();
    void submit(Scan scan);
    void sync(const std::shared_ptr<Scanner> &desiredSource, const Json &desiredMounts,
              const string &distro, const std::set<string> &currentPeers,
              SensorSettings &settings, const fs::path &settingsFile,
              const std::function<void()> &ensureWsl);
    void writeStatus(Json &value, const SensorSettings &settings);
};
} // namespace sm
