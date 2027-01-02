#include "bridge.hpp"

namespace sm {
bool Sensors::canBridgeSensors([[maybe_unused]] const Options &opts) {
#ifdef __APPLE__
    return false;
#elif defined(_WIN32)
    return fs::is_regular_file(wsl());
#else
    const auto readiness = usbip::probeLinuxReadiness(executablePath());
    return usbip::evaluateLinuxReadiness(readiness, !opts.loopbackOnly && !opts.noAutoMount);
#endif
}

Sensors::Sensors(const Options &opts, Log &log)
    : opts(opts), log(log), file(opts.data / "sensors.json"), mounts(opts, log),
      usbBridge(opts, log, timing, mounts, camera), lidarCtrl(opts, log, mounts, gate) {
    if (fs::is_regular_file(file)) {
        try {
            auto saved = readJson(file);
            require(saved.is_object(), "Invalid sensor config");
            settings.data = std::move(saved);
            update({});
        } catch (const std::exception &e) {
            log.write("USB", e.what(), true);
            settings.data = Json::object();
        }
    }
    initialized = true;
    snapshot = describe();
    thread = std::jthread([this](std::stop_token stop) { loop(stop); });
}

Sensors::~Sensors() {
    thread.request_stop();
    wake.notify_all();
    thread.join();
    lidarCtrl.stop();
}

void Sensors::request(Command cmd) {
    std::lock_guard guard(gate);
    require(commands.size() < 32, "Sensor queue full");
    commands.push_back(std::move(cmd));
    wake.notify_one();
}
void Sensors::bind(Channels next, Channels declared, std::shared_ptr<Scanner> scanner, Json bindings) {
    std::lock_guard guard(gate);
    requestedSource = std::move(scanner);
    requestedMounts = std::move(bindings);
    desired = std::move(next);
    desiredDeclared = std::move(declared);
    wake.notify_one();
}

void Sensors::peers(std::set<string> addresses) {
    std::lock_guard guard(gate);
    paired = std::move(addresses);
    peersChanged = true;
    wake.notify_one();
}

void Sensors::submit(Scan scan) { lidarCtrl.submit(std::move(scan)); }
Json Sensors::status() { std::lock_guard guard(gate); return snapshot; }

std::deque<Sensors::Response> Sensors::poll() {
    std::lock_guard guard(gate);
    return std::exchange(responses, {});
}

void Sensors::list() {
    distros = mounts.distros();
    if (!distros.empty() && std::find(distros.begin(), distros.end(), distro) == distros.end())
        distro = distros.front();
}

void Sensors::ensureWsl() {
#ifdef _WIN32
    if (opts.loopbackOnly || opts.noAutoMount) return;
    if (distros.empty()) list();
    require(std::find(distros.begin(), distros.end(), distro) != distros.end(), "Please select an installed WSL2 distribution");
    if (mounts.hold(distro, true) && (lidarCtrl.active() || lidarCtrl.hasRoute())) lidarCtrl.stop();
#endif
}

void Sensors::update(const Json &p) {
    SensorSettings::UpdateContext ctx{
        camera.settings(), initialized, distro, distros, usbBridge.targetPort(),
        usbBridge.port(), usbBridge.listening(), opts.ephemeralSensors,
        usbBridge.cameraEnabled(), usbBridge.cdcEnabled(), lidarCtrl.isEnabled(),
        lidarCtrl.active(), lidarCtrl.activeTarget(), lidarCtrl.activeSourceIp(),
        lidarCtrl.activePort(), usbBridge.channels().empty() ? declaredChannels : usbBridge.channels(),
    };
    auto applied = settings.applyPatch(p, ctx);
    if (applied.shouldPersist) atomicWrite(file, applied.next.data.dump(2));
    if (applied.restartTransports) {
        lidarCtrl.stop();
        usbBridge.resetAll();
        mounts.hold(distro, false);
    }
    distro = applied.distro;
    settings = std::move(applied.next);
    usbBridge.setFlags(applied.enabled, applied.cdc, applied.wantedPort);
    lidarCtrl.setEnabled(applied.lidarEnabled);
    const bool hik = settings.cameraMode() == "hikvision-u3v";
    usbBridge.applyCameraSettings(applied.cameraConfig, hik, applied.remountCamera);
}

Json Sensors::describe() {
    const auto live = camera.settings(&camRevision, &camUrgentRevision);
    Json value = {
        {"selectedWslDistro", distro},
        {"availableWslDistros", distros},
        {"lastError", error.empty() ? Json(nullptr) : Json(error)},
    };
    usbBridge.writeStatus(value, settings, live, camRevision, declaredChannels);
    lidarCtrl.writeStatus(value, settings);
    return value;
}

void Sensors::publish(const Command &cmd) {
    auto next = describe();
    port = usbBridge.port();
    occupied = usbBridge.occupied() || lidarCtrl.inUse();
    std::lock_guard guard(gate);
    if (cmd.type == "sensors.wslList")
        responses.push_back({cmd.peer, cmd.type, cmd.id, {{"distros", distros}, {"selectedDistro", distro}}});
    const bool requested = cmd.type == "sensors.configure";
    if (next != snapshot || requested) {
        snapshot = next;
        responses.push_back({requested ? cmd.peer : "", "sensors.status", cmd.id, std::move(next)});
    }
    nextStatus = Clock::now() + 250ms;
}

void Sensors::loop(std::stop_token stop) {
    auto wslGuard = [this] { ensureWsl(); };
    while (!stop.stop_requested()) {
        Command cmd;
        Channels nextChannels, nextDeclared;
        std::shared_ptr<Scanner> desiredSource;
        Json desiredMounts;
        std::set<string> currentPeers;
        {
            std::unique_lock lock(gate);
            const bool busy = usbBridge.hasDevices() || lidarCtrl.active();
            if (commands.empty()) wake.wait_for(lock, busy ? 12ms : 250ms);
            if (stop.stop_requested()) break;
            if (!commands.empty()) {
                cmd = std::move(commands.front());
                commands.pop_front();
            }
            nextChannels = desired;
            nextDeclared = desiredDeclared;
            desiredSource = requestedSource;
            desiredMounts = requestedMounts;
            currentPeers = paired;
            if (peersChanged) {
                peersChanged = false;
                nextRetry = nextStatus = {};
            }
        }
        if (cmd.valid && !*cmd.valid) {
            std::lock_guard guard(gate);
            responses.push_back({cmd.peer, "control.rejected", cmd.id,
                                 {{"requestType", cmd.type}, {"reason", "Controller required"}}});
            cmd = {};
        }

        uint64_t currentUrgent = 0;
        camera.settings(nullptr, &currentUrgent);
        const bool declaredChanged = !std::equal(
            declaredChannels.begin(), declaredChannels.end(), nextDeclared.begin(), nextDeclared.end(),
            [](const auto &a, const auto &b) { return a->board == b->board && a->endpoint == b->endpoint; });
        if (declaredChanged) declaredChannels = std::move(nextDeclared);
        const bool rebound = lidarCtrl.needsRebind(desiredSource, desiredMounts);
        const bool changed = rebound || usbBridge.channelsDiffer(nextChannels) || declaredChanged;
        const bool due = Clock::now() >= nextStatus;
        if (cmd.type.empty() && !changed && !due && camUrgentRevision == currentUrgent) continue;
        const bool configuring = cmd.type == "sensors.configure" && cmd.payload.is_object() && !cmd.payload.empty();
        const bool touchesLidar = configuring &&
            (cmd.payload.contains("mid360SourceHost") || cmd.payload.contains("mid360TargetHost") ||
             cmd.payload.contains("mid360TargetPort") || cmd.payload.contains("mid360UdpEnabled") ||
             cmd.payload.contains("lidarNoiseMm"));
        try {
            if (configuring) {
                error.clear();
                usbBridge.clearRetryPause();
            }
            if (touchesLidar) lidarCtrl.clearError();
            if (cmd.type == "sensors.wslList") list();
            if (cmd.type == "sensors.configure") {
                update(cmd.payload);
                const bool lidarRouteInput =
                    cmd.payload.contains("mid360SourceHost") || cmd.payload.contains("mid360TargetHost");
                if (field(cmd.payload, "enabled", false) || field(cmd.payload, "cdcSerialEnabled", false) ||
                    field(cmd.payload, "mid360UdpEnabled", false) || (lidarCtrl.isEnabled() && lidarRouteInput)) {
                    mounts.allowRetry(cmd.created);
                }
            }
            const bool activeWork = usbBridge.hasActiveWork(nextChannels) ||
                lidarCtrl.active() || lidarCtrl.hasRoute() || lidarCtrl.isEnabled();
            if (changed || !cmd.type.empty() || (due && activeWork && Clock::now() >= nextRetry)) {
                string failure;
                const bool usbAttempted = usbBridge.reconcile(nextChannels, settings, distro, wslGuard, failure);
                try {
                    lidarCtrl.sync(desiredSource, desiredMounts, distro, currentPeers, settings, file, wslGuard);
                } catch (const std::exception &e) {
                    auto message = trim(e.what());
                    if (message.empty()) message = "MID-360 failed";
                    log.write("SENSORS", message, true);
                    if (lidarCtrl.active() || lidarCtrl.hasRoute()) lidarCtrl.stop();
                    lidarCtrl.setError(message);
                    if (failure.empty()) failure = std::move(message);
                    lidarCtrl.setEnabled(false);
                    if (settings.savedLidarEnabled()) {
                        settings.data["mid360UdpEnabled"] = false;
                        atomicWrite(file, settings.data.dump(2));
                    }
                }
                if (!usbBridge.listening() && !lidarCtrl.active() && !lidarCtrl.hasRoute())
                    mounts.hold(distro, false);
                if (!failure.empty()) {
                    error = std::move(failure);
                    nextRetry = Clock::now() + 3s;
                } else if (usbAttempted) {
                    error.clear();
                }
            }
        } catch (const std::exception &e) {
            error = trim(e.what());
            if (touchesLidar) lidarCtrl.setError(error);
            log.write("SENSORS", error, true);
            nextRetry = Clock::now() + 3s;
        }
        publish(cmd);
    }
    lidarCtrl.stop();
    usbBridge.resetAll();
    mounts.close();
}
} // namespace sm
