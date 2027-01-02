#include "lidar_manager.hpp"

namespace sm {
void LidarController::stopWorker() {
    std::shared_ptr<Lidar> old;
    {
        std::lock_guard lock(gate);
        old.swap(lidar);
    }
    old.reset();
    activeSource.reset();
    activeMounts = Json{};
}

void LidarController::stop() {
    stopWorker();
    if (routeOpen) {
        route.close(log, mounts);
        routeOpen = false;
    }
}

void LidarController::submit(Scan scan) {
    std::lock_guard lock(gate);
    if (lidar) lidar->submit(std::move(scan));
}

void LidarController::sync(const std::shared_ptr<Scanner> &desiredSource, const Json &desiredMounts,
                           const string &distro, const std::set<string> &currentPeers,
                           SensorSettings &settings, const fs::path &settingsFile,
                           const std::function<void()> &ensureWsl) {
    if (!enabled) {
        if (lidar || routeOpen) stop();
        return;
    }
    if (needsRebind(desiredSource, desiredMounts)) stopWorker();

    const auto requested = settings.lidarTargetHost();
    const auto requestedSource = settings.lidarSourceHost();
    const int port = settings.lidarTargetPort();
    if (routeOpen && (targetHost != requested || sourceHost != requestedSource)) stop();
    else if (lidar && port != destinationPort) stopWorker();

    if (routeOpen && route.requiresPairing && !currentPeers.contains(targetHost)) {
        stop();
        enabled = false;
        throw std::runtime_error("MID-360 requires a paired LAN peer");
    }
    if (requested.empty() && requestedSource.empty()) ensureWsl();

    if (!lidar) {
        targetHost = requested;
        sourceHost = requestedSource;
        destinationPort = port;
        try {
            if (!routeOpen) {
                route.open(distro, targetHost, sourceHost, currentPeers, opts.loopbackOnly, opts.noAutoMount, mounts);
                routeOpen = true;
            }
            auto next = std::make_shared<Lidar>(log, route, port, opts.ephemeralSensors, desiredMounts, desiredSource);
            {
                std::lock_guard lock(gate);
                lidar = std::move(next);
            }
            activeSource = desiredSource;
            activeMounts = desiredMounts;
        } catch (...) {
            if (!lidar) {
                route.close(log, mounts);
                routeOpen = false;
            }
            throw;
        }
        if (!settings.savedLidarEnabled()) {
            settings.data["mid360UdpEnabled"] = true;
            atomicWrite(settingsFile, settings.data.dump(2));
        }
        lastError.clear();
    }
    lidar->setNoise(settings.lidarNoiseMm());
}

void LidarController::writeStatus(Json &value, const SensorSettings &settings) {
    value["lidarError"] = lastError.empty() ? Json(nullptr) : Json(lastError);
    value["savedMid360UdpEnabled"] = settings.savedLidarEnabled();
    value["mid360UdpEnabled"] = false;
    value["mid360SourceHost"] = settings.lidarSourceHost();
    value["mid360TargetHost"] = lidar ? route.target.to_string() : field(settings.data, "mid360TargetHost", "127.0.0.1");
    value["mid360TargetPort"] = settings.lidarTargetPort();
    value["mid360PointsPerSec"] = 0;
    value["lidarSourceIp"] = "";
    value["lidarPointHz"] = 0;
    value["lidarImuHz"] = 0;
    value["lidarNoiseMm"] = settings.lidarNoiseMm();
    if (lidar) lidar->status(value);
}
} // namespace sm
