#include "bridge.hpp"

namespace sm {
Sensors::Sensors(const Options &opts, Log &log) : opts(opts), log(log), file(opts.data/"sensors.json"),
    mounts(opts,log), wantedPort(opts.ephemeralSensors ? 0 : 3241) {
    if (fs::is_regular_file(file)) {
        try {
            auto saved = readJson(file);
            require(saved.is_object(),"Invalid sensor config");
            settings = saved;
            update({});
        } catch (const std::exception &e) {
            log.write("USB",e.what(),true);
            settings = Json::object();
        }
    }
    snapshot = describe();
    thread = std::jthread([this](std::stop_token stop){ loop(stop); });
}
Sensors::~Sensors() {
    thread.request_stop();
    wake.notify_all();
    thread.join();
    stopLidar();
}
void Sensors::request(Command cmd) {
    std::lock_guard guard(gate);
    require(commands.size()<32,"Sensor queue full");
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
void Sensors::submit(Scan scan) {
    std::lock_guard guard(gate);
    if (lidar) lidar->submit(std::move(scan));
}
void Sensors::stopLidarWorker() {
    std::shared_ptr<Lidar> old;
    { std::lock_guard lock(gate); old.swap(lidar); }
    old.reset();
}
void Sensors::stopLidar() {
    stopLidarWorker();
    if (routeOpen) {
        route.close(log,mounts);
        routeOpen = false;
    }
}
void Sensors::ensureWsl() {
#ifdef _WIN32
    if (opts.loopbackOnly || opts.noAutoMount) return;
    if (distros.empty()) list();
    require(std::find(distros.begin(),distros.end(),distro) != distros.end(),"请选择已安装的 WSL2 发行版");
    if (mounts.hold(distro,true) && (lidar || routeOpen)) stopLidar();
#endif
}
void Sensors::syncLidar() {
    if (!lidarEnabled) return;
    auto requested = field(settings,"mid360TargetHost");
    auto requestedSource = field(settings,"mid360SourceHost");
    auto port = field(settings,"mid360TargetPort",56301);
    std::set<string> currentPeers;
    { std::lock_guard lock(gate); currentPeers = paired; }
    if (routeOpen && (target!=requested || sourceHost!=requestedSource)) stopLidar();
    else if (lidar && port!=destination) stopLidarWorker();
    if (routeOpen && route.requiresPairing && !currentPeers.contains(target)) {
        stopLidar();
        lidarEnabled = false;
        throw std::runtime_error("MID-360 requires a paired LAN peer");
    }
    if (requested.empty() && requestedSource.empty()) ensureWsl();
    if (!lidar) {
        target = requested;
        sourceHost = requestedSource;
        destination = port;
        try {
            if (!routeOpen) {
                route.open(distro,target,sourceHost,currentPeers,opts.loopbackOnly,opts.noAutoMount,mounts);
                routeOpen = true;
            }
            auto next = std::make_shared<Lidar>(log,route,port,opts.ephemeralSensors,lidarMounts,source);
            std::lock_guard lock(gate);
            lidar = std::move(next);
        } catch (...) {
            if (!lidar) { route.close(log,mounts); routeOpen = false; }
            throw;
        }
        if (!field(settings,"mid360UdpEnabled",false)) {
            settings["mid360UdpEnabled"] = true;
            atomicWrite(file,settings.dump(2));
        }
        lidarError.clear();
    }
    lidar->setNoise(field(settings,"lidarNoiseMm",0.));
}
Json Sensors::status() { std::lock_guard guard(gate); return snapshot; }
std::deque<Sensors::Response> Sensors::poll() {
    std::lock_guard guard(gate);
    return std::exchange(responses,{});
}
void Sensors::list() {
    distros = mounts.distros();
    if (!distros.empty() && std::find(distros.begin(),distros.end(),distro) == distros.end()) distro = distros.front();
}
void Sensors::remove(int bus) {
    if (usb) usb->replace(bus,{});
    if (bus == 1) video.reset();
    mounts.detach(bus);
}
void Sensors::removeSerials() {
    std::vector<int> buses;
    for (auto &slot : serials) {
        if (usb) usb->replace(slot.bus,{});
        buses.push_back(slot.bus);
    }
    serials.clear();
    rates.clear();
    if (!buses.empty()) mounts.detachMany(buses);
}
bool Sensors::reconcile(const Channels &next, string &failure) {
    auto record = [&](const std::exception &e) {
        auto message = trim(e.what());
        if (message.empty()) message = "USB/IP mount failed";
        log.write("SENSORS",message,true);
        failure = std::move(message);
    };
#ifdef _WIN32
    constexpr bool autoRetry = true;
#else
    constexpr bool autoRetry = false;
#endif
    auto videoId = cameraIdentity();
    auto cameraLink = field(settings,"cameraSymlink");
    string mode = field(settings,"cameraMode","hikvision-u3v") == "hikvision-u3v" ? "u3v" : "uvc";
    const bool videoDropped = video && !opts.loopbackOnly && !opts.noAutoMount && !video->attached;
    if (video && (!enabled || mode != protocol || cameraId != videoId || videoLink != cameraLink || videoDropped)) {
        remove(1);
        if (videoDropped && mounts.interactive()) enabled = false;
    }
    std::vector<SerialSlot> desiredSerials;
    bool serialPlanFailed = false;
    if (cdc && !next.empty()) {
        try { desiredSerials = planSerial(next,settings); }
        catch (const std::exception &e) {
            record(e);
            serialPlanFailed = true;
            if (!autoRetry) cdc = false;
        }
    }
    auto sameSlot = [](const SerialSlot &a, const SerialSlot &b) {
        return a.bus == b.bus && a.id == b.id && a.channels == b.channels && a.symlinks == b.symlinks;
    };
    bool anySerialDropped = false;
    std::vector<int> detachBuses;
    for (auto it = serials.begin(); it != serials.end(); ) {
        const bool dropped = !opts.loopbackOnly && !opts.noAutoMount && (!it->device || !it->device->attached);
        if (dropped) anySerialDropped = true;
        const bool keep = !serialPlanFailed && !dropped &&
            std::any_of(desiredSerials.begin(),desiredSerials.end(),[&](const SerialSlot &w){ return sameSlot(*it,w); });
        if (!keep) {
            if (usb) usb->replace(it->bus,{});
            detachBuses.push_back(it->bus);
            it = serials.erase(it);
        } else ++it;
    }
    if (!detachBuses.empty()) mounts.detachMany(detachBuses);
    if (anySerialDropped && mounts.interactive()) {
        cdc = false;
        removeSerials();
        desiredSerials.clear();
    }
    if (serials.empty()) rates.clear();
    std::vector<SerialSlot> toAttach;
    for (auto &w : desiredSerials) {
        if (std::none_of(serials.begin(),serials.end(),[&](const SerialSlot &s){ return sameSlot(s,w); }))
            toAttach.push_back(w);
    }
    channels = next;
    const bool needVideo = enabled && !video;
    const bool needSerial = !toAttach.empty();
    const bool attempted = needVideo || needSerial;
    if (needVideo || needSerial) {
        try {
            ensureWsl();
            if (!usb) usb = std::make_unique<UsbServer>(log,timing,wantedPort);
        } catch (const std::exception &e) {
            record(e);
            if (!autoRetry) {
                if (needVideo) enabled = false;
                if (needSerial) cdc = false;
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
        camera.configure(config);
        video = mode == "u3v" ? makeU3v(cameraId,camera,opts.root/"runtime"/"manifests"/"camera-hikvision-u3v.xml") : makeUvc(cameraId,camera);
        usb->replace(1,video);
        try {
            mounts.attach(*usb,distro,1,protocol,videoLink);
        } catch (const std::exception &e) {
            remove(1);
            if (!autoRetry) enabled = false;
            record(e);
        }
    }
    if (needSerial) {
        std::vector<Mounts::SerialSpec> specs;
        std::vector<int> addedBuses;
        specs.reserve(toAttach.size());
        addedBuses.reserve(toAttach.size());
        for (auto &slot : toAttach) {
            slot.device = makeSerial(slot.id,slot.channels,slot.bus);
            usb->replace(slot.bus,slot.device);
            specs.push_back({slot.bus,slot.symlinks});
            addedBuses.push_back(slot.bus);
        }
        try {
            mounts.attachSerial(*usb,distro,specs);
            for (auto &slot : toAttach) serials.push_back(std::move(slot));
            std::sort(serials.begin(),serials.end(),[](const SerialSlot &a, const SerialSlot &b){ return a.bus < b.bus; });
        } catch (const std::exception &e) {
            for (int b : addedBuses) usb->replace(b,{});
            mounts.detachMany(addedBuses);
            if (!autoRetry && serials.empty()) cdc = false;
            record(e);
        }
    }
    if (!video && serials.empty() && !enabled && !(cdc && !channels.empty())) usb.reset();
    return attempted;
}
Json Sensors::describe() {
    auto live = camera.settings(&revision);
    auto videoId = cameraIdentity();
    const auto &portList = channels.empty() ? declaredChannels : channels;
    auto primarySerialId = serialIdentity(portList.empty() ? nullptr : portList.front().get(),settings);
    auto primarySerialLink = portList.empty() ? field(settings,"serialSymlink")
        : serialLinkFor(*portList.front(),0,portList.size(),settings);
    Json nodes = Json::array();
    Json ports = Json::array();
    auto now = Clock::now();
    double seconds = std::chrono::duration<double>(now-lastRates).count();
    size_t globalIndex = 0;
    for (auto &slot : serials) {
        if (!slot.device || !(slot.device->attached || opts.loopbackOnly || opts.noAutoMount)) continue;
        auto &names = mounts.nodes(slot.bus);
        const auto busId = "1-" + to_string(slot.bus);
        for (size_t i=0; i<slot.channels.size(); ++i) {
            auto &c = slot.channels[i];
            std::lock_guard lock(c->mutex);
            auto &rate = rates[c.get()];
            if (seconds >= .25) {
                rate.tx = (c->delivered-rate.sent)/seconds;
                rate.rx = (c->accepted-rate.received)/seconds;
                rate.sent = c->delivered; rate.received = c->accepted;
            }
            const auto link = i < slot.symlinks.size() ? slot.symlinks[i] : string{};
            const auto fallbackPath = !link.empty() ? link : "/dev/ttyACM" + to_string(globalIndex);
            nodes.push_back({{"key",channelKey(*c)},{"boardName",c->board},{"peripheralName","CDC"+to_string(c->endpoint)},
                {"devicePath",i<names.size() ? names[i] : fallbackPath},
                {"opened",c->connected},{"txBytesPerSec",rate.tx},{"rxBytesPerSec",rate.rx},
                {"vendorProduct",slot.id.vidPid},{"deviceName",slot.id.product},{"serialNumber",slot.id.serial},
                {"symlink",link},{"busId",busId}});
            ++globalIndex;
        }
    }
    for (size_t i=0; i<portList.size(); ++i) {
        auto &c = *portList[i];
        auto id = serialIdentity(&c,settings);
        auto link = serialLinkFor(c,i,portList.size(),settings);
        ports.push_back({{"key",channelKey(c)},{"boardName",c.board},{"peripheralName","CDC"+to_string(c.endpoint)},
            {"vendorProduct",id.vidPid},{"deviceName",id.product},{"serialNumber",id.serial},{"symlink",link}});
    }
    if (seconds >= .25) lastRates = now;
    const bool allSerialAttached = !serials.empty() && nodes.size() == channels.size() &&
        std::all_of(serials.begin(),serials.end(),[](const SerialSlot &s){ return s.device && s.device->attached; });
    auto mode = field(settings,"cameraMode","hikvision-u3v");
    Json serialConfigs = settings.contains("serialConfigs") && settings.at("serialConfigs").is_object()
        ? settings.at("serialConfigs") : Json::object();
    Json value = {{"enabled",bool(video)}, {"usbipPort",usb ? usb->port() : 0},{"usbipListening",bool(usb)},
        {"cameraMode",mode},{"cameraWidth",live.width},{"cameraHeight",live.height},{"cameraFps",live.fps},
        {"cameraLiveSettings",{{"width",live.width},{"height",live.height},{"frameRate",live.fps},{"exposureUs",live.exposureUs},
            {"gainDb",live.gainDb},{"autoExposure",live.automatic},{"streaming",live.streaming},{"revision",revision}}},
        {"cameraExposureMs",live.exposureUs*.001},{"cameraGainDb",live.gainDb},{"cameraNodes",mounts.nodes(1)},
        {"cameraVendorProduct",videoId.vidPid},{"cameraModelName",videoId.product},{"cameraSerialNumber",videoId.serial},
        {"cameraCustomName",videoId.user},{"cameraDeviceName",mode == "hikvision-u3v" ? videoId.vendor : videoId.product},
        {"cameraSymlink",field(settings,"cameraSymlink")},{"selectedWslDistro",distro},{"availableWslDistros",distros},
        {"serialNodes",nodes},{"serialPorts",ports},{"serialConfigs",std::move(serialConfigs)},
        {"cdcSerialAttached",allSerialAttached},{"cdcSerialEnabled",cdc},
        {"serialVendorProduct",primarySerialId.vidPid},{"serialDeviceName",primarySerialId.product},{"serialSerialNumber",primarySerialId.serial},
        {"serialSymlink",primarySerialLink},{"lastError",error.empty() ? Json(nullptr) : Json(error)},
        {"lidarError",lidarError.empty() ? Json(nullptr) : Json(lidarError)},
        {"savedCameraEnabled",field(settings,"enabled",false)},{"savedCdcSerialEnabled",field(settings,"cdcSerialEnabled",false)},
        {"savedMid360UdpEnabled",field(settings,"mid360UdpEnabled",false)},{"mid360UdpEnabled",false},
        {"mid360SourceHost",field(settings,"mid360SourceHost")},
        {"mid360TargetHost",lidar ? route.target.to_string() : field(settings,"mid360TargetHost","127.0.0.1")},
        {"mid360TargetPort",field(settings,"mid360TargetPort",56301)},
        {"mid360PointsPerSec",0},{"lidarSourceIp",""},{"lidarPointHz",0},{"lidarImuHz",0},{"lidarNoiseMm",field(settings,"lidarNoiseMm",0.)}};
    timing.status(value);
    if (lidar) lidar->status(value);
    return value;
}
void Sensors::publish(const Command &cmd) {
    auto next = describe();
    port = usb ? usb->port() : 0;
    const bool anySerialAttached = std::any_of(serials.begin(),serials.end(),[](const SerialSlot &s){ return s.device && s.device->attached; });
    occupied = (video && video->attached) || anySerialAttached || (lidar && lidar->inUse());
    std::lock_guard guard(gate);
    if (cmd.type == "sensors.wslList") responses.push_back({cmd.peer,cmd.type,cmd.id,{{"distros",distros},{"selectedDistro",distro}}});
    bool requested = cmd.type == "sensors.configure";
    if (next != snapshot || requested) {
        snapshot = next;
        responses.push_back({requested ? cmd.peer : "","sensors.status",cmd.id,std::move(next)});
    }
    nextStatus = Clock::now()+250ms;
}
void Sensors::loop(std::stop_token stop) {
    while (!stop.stop_requested()) {
        Command cmd;
        Channels next, nextDeclared;
        bool rebound = false;
        {
            std::unique_lock lock(gate);
            if (commands.empty()) wake.wait_for(lock,video || !serials.empty() || lidar ? 12ms : 250ms);
            if (stop.stop_requested()) break;
            if (!commands.empty()) { cmd = std::move(commands.front()); commands.pop_front(); }
            next = desired;
            nextDeclared = desiredDeclared;
            if (peersChanged) {
                peersChanged = false;
                nextRetry = nextStatus = {};
            }
            if (source != requestedSource || requestedMounts != lidarMounts) {
                source = requestedSource;
                lidarMounts = requestedMounts;
                rebound = true;
            }
        }
        if (cmd.valid && !*cmd.valid) {
            std::lock_guard guard(gate);
            responses.push_back({cmd.peer,"control.rejected",cmd.id,{{"requestType",cmd.type},{"reason","Controller required"}}});
            cmd = {};
        }
        uint64_t current;
        camera.settings(&current);
        bool declaredChanged = !std::equal(declaredChannels.begin(), declaredChannels.end(), nextDeclared.begin(), nextDeclared.end(),
            [](const auto &a, const auto &b) { return a->board == b->board && a->endpoint == b->endpoint; });
        if (declaredChanged) declaredChannels = std::move(nextDeclared);
        bool changed = rebound || channels != next || declaredChanged;
        bool due = Clock::now() >= nextStatus;
        if (cmd.type.empty() && !changed && !due && revision == current) continue;
        const bool configuring = cmd.type == "sensors.configure" && cmd.payload.is_object() && !cmd.payload.empty();
        const bool touchesLidar = configuring &&
            (cmd.payload.contains("mid360SourceHost") || cmd.payload.contains("mid360TargetHost") ||
             cmd.payload.contains("mid360TargetPort") || cmd.payload.contains("mid360UdpEnabled") ||
             cmd.payload.contains("lidarNoiseMm"));
        try {
            if (configuring) error.clear();
            if (touchesLidar) lidarError.clear();
            if (cmd.type == "sensors.wslList") list();
            if (cmd.type == "sensors.configure") {
                update(cmd.payload);
                const bool lidarRouteInput = cmd.payload.contains("mid360SourceHost") || cmd.payload.contains("mid360TargetHost");
                if (field(cmd.payload,"enabled",false) || field(cmd.payload,"cdcSerialEnabled",false) ||
                    field(cmd.payload,"mid360UdpEnabled",false) || (lidarEnabled && lidarRouteInput))
                    mounts.allowRetry(cmd.created);
            }
            const bool activeWork = video || !serials.empty() || lidar || routeOpen || enabled || (cdc && !next.empty()) || lidarEnabled;
            if (changed || !cmd.type.empty() || (due && activeWork && Clock::now()>=nextRetry)) {
                string failure;
                if (rebound && lidar) stopLidarWorker();
                if (!lidarEnabled && (lidar || routeOpen)) stopLidar();
                const bool usbAttempted = reconcile(next,failure);
                try {
                    syncLidar();
                } catch (const std::exception &e) {
                    auto message = trim(e.what());
                    if (message.empty()) message = "MID-360 failed";
                    log.write("SENSORS",message,true);
                    if (lidar || routeOpen) stopLidar();
                    lidarError = message;
                    if (failure.empty()) failure = std::move(message);
                    lidarEnabled = false;
                    if (field(settings,"mid360UdpEnabled",false)) {
                        settings["mid360UdpEnabled"] = false;
                        atomicWrite(file,settings.dump(2));
                    }
                }
                if (!usb && !lidar && !routeOpen) mounts.hold(distro,false);
                if (!failure.empty()) {
                    error = std::move(failure);
                    nextRetry = Clock::now()+3s;
                } else if (usbAttempted) {
                    error.clear();
                }
            }
        } catch (const std::exception &e) {
            error = trim(e.what());
            if (touchesLidar) lidarError = error;
            log.write("SENSORS",error,true);
            channels = next;
            nextRetry = Clock::now()+3s;
        }
        publish(cmd);
    }
    stopLidar();
    usb.reset();
    mounts.close();
}
} // namespace sm
