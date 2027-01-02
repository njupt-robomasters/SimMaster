#include "usb_manager.hpp"

namespace sm {
void UsbBridge::Traffic::sample(uint64_t delivered, uint64_t accepted, double seconds) {
    if (!initialized) {
        sent = delivered;
        received = accepted;
        tx = rx = 0;
        initialized = true;
        return;
    }
    if (seconds < .25) return;
    tx = delivered >= sent ? double(delivered - sent) / seconds : 0.;
    rx = accepted >= received ? double(accepted - received) / seconds : 0.;
    sent = delivered;
    received = accepted;
}

UsbBridge::UsbBridge(const Options &opts, Log &log, Timing &timing, Mounts &mounts, CameraStream &camera)
    : opts(opts), log(log), timing(timing), mounts(mounts), camera(camera),
      wantedPort(opts.ephemeralSensors ? 0 : 3241) {}

void UsbBridge::setFlags(bool nextEnabled, bool nextCdc, int nextPort) {
    enabled = nextEnabled;
    cdc = nextCdc;
    wantedPort = nextPort;
}

void UsbBridge::applyCameraSettings(CameraSettings config, bool hik, bool remount) {
    if (remount) removeCamera();
    if (!video || !enabled || protocol != (hik ? "u3v" : "uvc")) {
        config.streaming = false;
        config.bayer = hik;
    }
    camera.configure(config, /*urgent=*/true);
}

void UsbBridge::removeCamera() {
    if (usb) usb->replace(1, {});
    video.reset();
    mounts.detach(1);
}

void UsbBridge::removeSerials() {
    std::vector<int> buses;
    for (auto &slot : serials) {
        if (usb) usb->replace(slot.bus, {});
        buses.push_back(slot.bus);
    }
    serials.clear();
    if (!buses.empty()) mounts.detachMany(buses);
}

void UsbBridge::resetAll() {
    removeCamera();
    removeSerials();
    usb.reset();
}

bool UsbBridge::hasActiveWork(const Channels &desired) const {
    return bool(video) || !serials.empty() || enabled || (cdc && !desired.empty() && !serialRetryPaused);
}

bool UsbBridge::occupied() const {
    const bool anySerialAttached = std::any_of(
        serials.begin(), serials.end(),
        [](const SerialSlot &s) { return s.device && s.device->attached; });
    return (video && video->attached) || anySerialAttached;
}

bool UsbBridge::reconcile(const Channels &next, const SensorSettings &settings, const string &distro,
                          const std::function<void()> &ensureWsl, string &failure) {
    auto record = [&](const std::exception &e) {
        auto message = trim(e.what());
        if (message.empty()) message = "USB/IP mount failed";
        log.write("SENSORS", message, true);
        failure = std::move(message);
    };
#ifdef _WIN32
    constexpr bool autoRetry = true;
#else
    constexpr bool autoRetry = false;
#endif
    if (next != appliedChannels) serialRetryPaused = false;

    const auto videoId = settings.cameraIdentity();
    const auto cameraLink = settings.cameraSymlink();
    const string mode = settings.cameraMode() == "hikvision-u3v" ? "u3v" : "uvc";
    const bool videoDropped = video && !opts.loopbackOnly && !opts.noAutoMount && !video->attached;
    if (video && (!enabled || mode != protocol || cameraId != videoId || videoLink != cameraLink || videoDropped)) {
        removeCamera();
        if (videoDropped && mounts.interactive()) enabled = false;
    }

    std::vector<SerialPlanEntry> desiredSerials;
    bool serialPlanFailed = false;
    if (cdc && !next.empty()) {
        try {
            desiredSerials = settings.planSerial(next);
        } catch (const std::exception &e) {
            record(e);
            serialPlanFailed = true;
            if (!autoRetry) {
                cdc = false;
                serialRetryPaused = true;
            }
        }
    }

    bool anySerialDropped = false;
    std::vector<int> detachBuses;
    for (auto it = serials.begin(); it != serials.end();) {
        const bool dropped = !opts.loopbackOnly && !opts.noAutoMount && (!it->device || !it->device->attached);
        if (dropped) anySerialDropped = true;
        const bool keep = !serialPlanFailed && !dropped &&
            std::any_of(desiredSerials.begin(), desiredSerials.end(),
                        [&](const SerialPlanEntry &w) { return it->matches(w); });
        if (!keep) {
            if (usb) usb->replace(it->bus, {});
            detachBuses.push_back(it->bus);
            it = serials.erase(it);
        } else {
            ++it;
        }
    }
    if (!detachBuses.empty()) mounts.detachMany(detachBuses);
    if (anySerialDropped && mounts.interactive()) {
        cdc = false;
        removeSerials();
        desiredSerials.clear();
    }

    std::vector<SerialPlanEntry> toAttach;
    if (!serialRetryPaused) {
        for (auto &w : desiredSerials) {
            if (std::none_of(serials.begin(), serials.end(), [&](const SerialSlot &s) { return s.matches(w); }))
                toAttach.push_back(w);
        }
    }

    appliedChannels = next;
    const bool needVideo = enabled && !video;
    const bool needSerial = !toAttach.empty();
    const bool attempted = needVideo || needSerial;
    if (needVideo || needSerial) {
        try {
            ensureWsl();
            if (!usb) usb = std::make_unique<UsbServer>(log, timing, wantedPort);
        } catch (const std::exception &e) {
            record(e);
            if (!autoRetry) {
                if (needVideo) enabled = false;
                if (needSerial) {
                    if (serials.empty()) cdc = false;
                    serialRetryPaused = true;
                }
            }
            if (!video && serials.empty()) usb.reset();
            return true;
        }
    }

    if (needVideo) {
        protocol = mode;
        cameraId = videoId;
        videoLink = cameraLink;
        auto config = camera.settings();
        config.streaming = false;
        config.bayer = mode == "u3v";
        camera.configure(config, /*urgent=*/true);
        video = mode == "u3v"
            ? makeU3v(cameraId, camera, opts.root / "runtime" / "manifests" / "camera-hikvision-u3v.xml")
            : makeUvc(cameraId, camera);
        usb->replace(1, video);
        try {
            mounts.attach(*usb, distro, 1, protocol, videoLink);
        } catch (const std::exception &e) {
            removeCamera();
            if (!autoRetry) enabled = false;
            record(e);
        }
    }

    if (needSerial) {
        std::vector<SerialSlot> built;
        std::vector<Mounts::SerialSpec> specs;
        std::vector<int> addedBuses;
        built.reserve(toAttach.size());
        specs.reserve(toAttach.size());
        addedBuses.reserve(toAttach.size());
        for (auto &plan : toAttach) {
            SerialSlot slot{plan.bus, plan.id, plan.channels, plan.symlinks, {}, std::vector<Traffic>(plan.channels.size())};
            slot.device = makeSerial(slot.id, slot.channels, slot.bus);
            usb->replace(slot.bus, slot.device);
            specs.push_back({slot.bus, slot.symlinks});
            addedBuses.push_back(slot.bus);
            built.push_back(std::move(slot));
        }
        try {
            mounts.attachSerial(*usb, distro, specs);
            for (auto &slot : built) serials.push_back(std::move(slot));
            std::sort(serials.begin(), serials.end(),
                      [](const SerialSlot &a, const SerialSlot &b) { return a.bus < b.bus; });
        } catch (const std::exception &e) {
            for (int b : addedBuses) usb->replace(b, {});
            mounts.detachMany(addedBuses);
            if (!autoRetry) {
                if (serials.empty()) cdc = false;
                serialRetryPaused = true;
            }
            record(e);
        }
    }

    if (!video && serials.empty() && !enabled && !(cdc && !appliedChannels.empty())) usb.reset();
    return attempted;
}

void UsbBridge::writeStatus(Json &value, const SensorSettings &settings, const CameraSettings &live, uint64_t camRevision,
                            const Channels &declaredChannels) {
    const auto videoId = settings.cameraIdentity();
    const auto &portList = appliedChannels.empty() ? declaredChannels : appliedChannels;
    const auto primarySerialId = settings.serialIdentity(portList.empty() ? nullptr : portList.front().get());
    const auto primarySerialLink = portList.empty() ? string{} : settings.serialLinkFor(*portList.front());

    Json nodes = Json::array();
    Json ports = Json::array();
    Strings openedKeys;
    const auto now = Clock::now();
    const bool hasBaseline = lastRates != Clock::time_point{};
    const double seconds = hasBaseline ? std::chrono::duration<double>(now - lastRates).count() : 0.;

    size_t globalIndex = 0;
    for (auto &slot : serials) {
        if (!slot.device || !(slot.device->attached || opts.loopbackOnly || opts.noAutoMount)) continue;
        auto &names = mounts.nodes(slot.bus);
        const auto busId = "1-" + to_string(slot.bus);
        if (slot.traffic.size() != slot.channels.size()) slot.traffic.resize(slot.channels.size());
        for (size_t i = 0; i < slot.channels.size(); ++i) {
            auto &c = slot.channels[i];
            std::lock_guard lock(c->mutex);
            auto &rate = slot.traffic[i];
            if (!hasBaseline) rate.sample(c->delivered, c->accepted, 0.);
            else if (seconds >= .25) rate.sample(c->delivered, c->accepted, seconds);
            const auto key = SensorSettings::channelKey(*c);
            if (c->connected) openedKeys.push_back(key);
            const auto link = i < slot.symlinks.size() ? slot.symlinks[i] : string{};
            const auto fallbackPath = !link.empty() ? link : "/dev/ttyACM" + to_string(globalIndex);
            nodes.push_back({{"key", key}, {"boardName", c->board}, {"peripheralName", "CDC" + to_string(c->endpoint)},
                             {"devicePath", i < names.size() ? names[i] : fallbackPath},
                             {"opened", c->connected}, {"txBytesPerSec", rate.tx}, {"rxBytesPerSec", rate.rx},
                             {"vendorProduct", slot.id.vidPid}, {"deviceName", slot.id.product},
                             {"serialNumber", slot.id.serial}, {"symlink", link}, {"busId", busId}});
            ++globalIndex;
        }
    }
    for (size_t i = 0; i < portList.size(); ++i) {
        auto &c = *portList[i];
        auto id = settings.serialIdentity(&c);
        auto link = settings.serialLinkFor(c);
        ports.push_back({{"key", SensorSettings::channelKey(c)}, {"boardName", c.board},
                         {"peripheralName", "CDC" + to_string(c.endpoint)},
                         {"vendorProduct", id.vidPid}, {"deviceName", id.product},
                         {"serialNumber", id.serial}, {"symlink", link}});
    }
    if (!hasBaseline || seconds >= .25) lastRates = now;

    const bool allSerialAttached = !serials.empty() && nodes.size() == appliedChannels.size() &&
        std::all_of(serials.begin(), serials.end(),
                    [](const SerialSlot &s) { return s.device && s.device->attached; });
    const auto mode = settings.cameraMode();
    const auto report = timing.snapshot(live.streaming, openedKeys);

    value["enabled"] = bool(video);
    value["usbipPort"] = usb ? usb->port() : 0;
    value["usbipListening"] = bool(usb);
    value["cameraMode"] = mode;
    value["cameraWidth"] = live.width;
    value["cameraHeight"] = live.height;
    value["cameraFps"] = live.fps;
    value["cameraLiveSettings"] = {
        {"width", live.width}, {"height", live.height}, {"frameRate", live.fps},
        {"exposureUs", live.exposureUs}, {"gainDb", live.gainDb}, {"autoExposure", live.automatic},
        {"streaming", live.streaming}, {"revision", camRevision},
    };
    value["cameraExposureMs"] = live.exposureUs * .001;
    value["cameraGainDb"] = live.gainDb;
    value["cameraNodes"] = mounts.nodes(1);
    value["cameraVendorProduct"] = videoId.vidPid;
    value["cameraModelName"] = videoId.product;
    value["cameraSerialNumber"] = videoId.serial;
    value["cameraCustomName"] = videoId.user;
    value["cameraDeviceName"] = mode == "hikvision-u3v" ? videoId.vendor : videoId.product;
    value["cameraSymlink"] = settings.cameraSymlink();
    value["serialNodes"] = std::move(nodes);
    value["serialPorts"] = std::move(ports);
    value["serialConfigs"] = settings.serialConfigs();
    value["cdcSerialAttached"] = allSerialAttached;
    value["cdcSerialEnabled"] = cdc;
    value["serialVendorProduct"] = primarySerialId.vidPid;
    value["serialDeviceName"] = primarySerialId.product;
    value["serialSerialNumber"] = primarySerialId.serial;
    value["serialSymlink"] = primarySerialLink;
    value["savedCameraEnabled"] = settings.savedCameraEnabled();
    value["savedCdcSerialEnabled"] = settings.savedCdcEnabled();
    value["cameraLatencyMs"] = report.cameraLatencyMs ? Json(*report.cameraLatencyMs) : Json(nullptr);
    value["imuLatencyMs"] = report.imuLatencyMs ? Json(*report.imuLatencyMs) : Json(nullptr);
    value["imageImuDeltaMs"] = report.imageImuDeltaMs ? Json(*report.imageImuDeltaMs) : Json(nullptr);
    value["cameraMeasuredFps"] = report.cameraMeasuredFps;
    value["cameraBandwidthMbps"] = report.cameraBandwidthMbps;
}
} // namespace sm
