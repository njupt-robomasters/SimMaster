#include "bridge.hpp"
#include <cstdio>

namespace sm {
namespace {
string printable(string value, const string &fallback = {}) {
    auto result = trim(value);
    if (result.empty()) return fallback;
    require(result.size()<=63 && std::all_of(result.begin(),result.end(),[](unsigned char c){return c>=32 && c<127;}),
            "Invalid USB identity");
    return result;
}
string descriptorText(const Json &fw, const char *key, const string &fallback) {
    auto text = field(fw,key);
    std::erase_if(text,[](unsigned char c){ return c<32 || c>=127; });
    return printable(text.substr(0,63),fallback);
}
string vidPid(const string &value, const string &fallback) {
    if (value.empty()) return fallback;
    auto parts = split(lower(trim(value)),':');
    require(parts.size() == 2,"Invalid USB VID:PID");
    for (auto &p : parts) require(p.size() == 4 && p != "0000" && p.find_first_not_of("0123456789abcdef") == string::npos,
                                  "Invalid USB VID:PID");
    return parts[0]+":"+parts[1];
}
}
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
    usb.reset();
}
void Sensors::request(Command cmd) {
    std::lock_guard guard(gate);
    require(commands.size()<32,"Sensor queue full");
    commands.push_back(std::move(cmd));
    wake.notify_one();
}
void Sensors::bind(Channels next, std::shared_ptr<Scanner> scanner, Json bindings) {
    std::lock_guard guard(gate);
    requestedSource = std::move(scanner);
    requestedMounts = std::move(bindings);
    desired = std::move(next);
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
void Sensors::stopLidar() {
    std::shared_ptr<Lidar> old;
    { std::lock_guard lock(gate); old.swap(lidar); }
    old.reset();
    route.close(log);
}
void Sensors::ensureWsl() {
#ifdef _WIN32
    if (opts.loopbackOnly || opts.noAutoMount) return;
    if (distros.empty()) list();
    require(std::find(distros.begin(),distros.end(),distro) != distros.end(),"请选择已安装的 WSL2 发行版");
    if (mounts.hold(distro,true) && lidar) stopLidar();
#endif
}
void Sensors::syncLidar() {
    if (!lidarEnabled) return;
    auto requested = field(settings,"mid360TargetHost");
    auto requestedSource = field(settings,"mid360SourceHost");
    auto port = field(settings,"mid360TargetPort",56301);
    std::set<string> currentPeers;
    { std::lock_guard lock(gate); currentPeers = paired; }
    // Re-check authorization if a paired LAN peer disconnected while streaming.
    if (lidar && !route.explicitLocal && !requested.empty() && !route.target.is_loopback() &&
        !currentPeers.contains(requested) && !localIpv4(route.target)) {
        stopLidar();
        lidarEnabled = false;
        throw std::runtime_error("MID-360 requires a paired LAN peer");
    }
    if (requested.empty() && requestedSource.empty()) ensureWsl();
    if (lidar && (target!=requested || sourceHost!=requestedSource || port!=destination)) stopLidar();
    if (!lidar) {
        target = requested;
        sourceHost = requestedSource;
        destination = port;
        try {
            route.open(distro,target,sourceHost,currentPeers,opts.loopbackOnly,opts.noAutoMount);
            auto next = std::make_shared<Lidar>(log,route,port,opts.ephemeralSensors,lidarMounts,source);
            std::lock_guard lock(gate);
            lidar = std::move(next);
        } catch (...) { route.close(log); throw; }
        if (!field(settings,"mid360UdpEnabled",false)) {
            settings["mid360UdpEnabled"] = true;
            atomicWrite(file,settings.dump(2));
        }
    }
    lidarError.clear();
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
void Sensors::update(const Json &p) {
    auto next = settings;
    auto mode = field(p,"cameraMode",field(next,"cameraMode","hikvision-u3v"));
    require(mode == "hikvision-u3v" || mode == "uvc-mjpeg","Invalid camera mode");
    next["cameraMode"] = mode;
    for (auto name : {"enabled","cdcSerialEnabled","mid360UdpEnabled"}) next[name] = field(p,name,field(next,name,false));
    for (auto name : {"cameraSymlink","serialSymlink","selectedWslDistro","mid360TargetHost","mid360SourceHost"}) {
        auto value = trim(field(p,name,field(next,name)));
        require(value.size()<=128,"Sensor option too long");
        next[name] = value;
    }
    for (auto name : {"serialDeviceName","serialSerialNumber"}) next[name] = printable(field(p,name,field(next,name)));
    next["serialVendorProduct"] = vidPid(field(p,"serialVendorProduct",field(next,"serialVendorProduct")),"");
    bool hik = mode == "hikvision-u3v";
    if (hik) {
        next["hikModel"] = printable(field(p,"cameraModelName",field(next,"hikModel")),"MV-CS016-10UC");
        next["hikSerial"] = printable(field(p,"cameraSerialNumber",field(next,"hikSerial")),"DA0000001");
        next["hikUser"] = printable(field(p,"cameraCustomName",field(next,"hikUser")));
    } else {
        next["uvcProduct"] = printable(field(p,"cameraDeviceName",field(p,"cameraModelName",field(next,"uvcProduct"))),"USB Camera");
        next["uvcSerial"] = printable(field(p,"cameraSerialNumber",field(next,"uvcSerial")),"200901010001");
        next["uvcVidPid"] = vidPid(field(p,"cameraVendorProduct",field(next,"uvcVidPid")),"0c45:6366");
    }
    auto current = camera.settings(), config = current;
    config.width = field(p,"cameraWidth",revision ? current.width : field(next,"cameraWidth",1440))&~1;
    config.height = field(p,"cameraHeight",revision ? current.height : field(next,"cameraHeight",1080))&~1;
    config.fps = field(p,"cameraFps",revision ? current.fps : field(next,"cameraFps",120));
    config.exposureUs = field(p,"cameraExposureMs",revision ? current.exposureUs*.001 : field(next,"cameraExposureMs",2.))*1000;
    config.gainDb = field(p,"cameraGainDb",revision ? current.gainDb : field(next,"cameraGainDb",0.));
    require(config.valid(),"Invalid camera settings");
    for (auto name : {"cameraWidth","cameraHeight","cameraFps","cameraExposureMs","cameraGainDb"})
        if (p.contains(name) && !p.at(name).is_null()) next[name] = p.at(name);
    next["lidarNoiseMm"] = std::clamp(field(p,"lidarNoiseMm",field(next,"lidarNoiseMm",0.)),0.,50.);
    next["mid360TargetPort"] = field(p,"mid360TargetPort",field(next,"mid360TargetPort",56301));
    require(next.at("mid360TargetPort")>0 && next.at("mid360TargetPort")<=65535,"Invalid LiDAR destination port");
    if (auto value = field(next,"mid360TargetHost"); !value.empty()) {
        asio::error_code ec;
        auto addr = asio::ip::make_address_v4(value, ec);
        require(!ec && usableUnicastV4(addr), "Invalid LiDAR target IP");
    }
    if (auto value = field(next,"mid360SourceHost"); !value.empty()) {
        asio::error_code ec;
        auto addr = asio::ip::make_address_v4(value, ec);
        require(!ec && usableUnicastV4(addr), "Invalid LiDAR source IP");
    }
    int requested = opts.ephemeralSensors ? 0 : field(p,"usbipPort",wantedPort);
    require(unsigned(requested)<=65535,"Invalid USB/IP port");
    auto selected = trim(field(p,"selectedWslDistro",distro.empty() ? field(next,"selectedWslDistro") : distro));
    if (selected.empty() && !distros.empty()) selected = distros.front();
    next["selectedWslDistro"] = selected;
    if (next != settings && !p.empty()) {
        auto persisted = next;
        // Persist mid360UdpEnabled=true only after syncLidar() verifies and binds the route.
        if (field(next,"mid360UdpEnabled",false) && !lidar)
            persisted["mid360UdpEnabled"] = field(settings,"mid360UdpEnabled",false);
        atomicWrite(file,persisted.dump(2));
    }
    if (selected != distro || (usb && requested && requested != wantedPort && usb->port()!=requested)) {
        stopLidar(); remove(1); remove(2); usb.reset(); mounts.hold(distro,false);
    }
    distro = selected;
    wantedPort = requested;
    settings = std::move(next);
    enabled = field(p,"enabled",enabled);
    cdc = field(p,"cdcSerialEnabled",cdc);
    lidarEnabled = field(p,"mid360UdpEnabled",lidarEnabled);
    if (!hik && (config.width != current.width || config.height != current.height)) remove(1);
    if (!video || !enabled || protocol != (hik ? "u3v" : "uvc")) {
        config.streaming = false;
        config.bayer = hik;
    }
    if (config != current) camera.configure(config);
}
UsbId Sensors::identity(int bus, const Channels &next) const {
    if (bus == 1) {
        if (field(settings,"cameraMode","hikvision-u3v") == "hikvision-u3v")
            return {"2bdf:0001","Hikrobot",field(settings,"hikModel","MV-CS016-10UC"),field(settings,"hikSerial","DA0000001"),field(settings,"hikUser")};
        return {field(settings,"uvcVidPid","0c45:6366"),"Generic",field(settings,"uvcProduct","USB Camera"),field(settings,"uvcSerial","200901010001")};
    }
    UsbId id{"0483:5740","STMicroelectronics","STM32 Virtual ComPort","00000000001A"};
    if (!next.empty()) {
        std::lock_guard lock(next.front()->mutex);
        auto &fw = next.front()->descriptor;
        if (field(fw,"vid",0) && field(fw,"pid",0)) {
            char text[10];
            std::snprintf(text,sizeof(text),"%04x:%04x",field(fw,"vid",0u),field(fw,"pid",0u));
            id.vidPid = text;
            id.vendor = descriptorText(fw,"vendor",id.vendor);
            id.product = descriptorText(fw,"product",id.product);
            id.serial = descriptorText(fw,"serial",id.serial);
        }
    }
    id.vidPid = vidPid(field(settings,"serialVendorProduct"),id.vidPid);
    id.product = printable(field(settings,"serialDeviceName"),id.product);
    id.serial = printable(field(settings,"serialSerialNumber"),id.serial);
    return id;
}
void Sensors::remove(int bus) {
    if (usb) usb->replace(bus,{});
    if (bus == 1) video.reset();
    else { serial.reset(); rates.clear(); }
    mounts.detach(bus);
}
void Sensors::reconcile(const Channels &next, string &failure) {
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
    auto videoId = identity(1,next), cdcId = identity(2,next);
    auto cameraLink = field(settings,"cameraSymlink"), cdcLink = field(settings,"serialSymlink");
    string mode = field(settings,"cameraMode","hikvision-u3v") == "hikvision-u3v" ? "u3v" : "uvc";
    const bool videoDropped = video && !opts.loopbackOnly && !opts.noAutoMount && !video->attached;
    if (video && (!enabled || mode != protocol || cameraId != videoId || videoLink != cameraLink || videoDropped)) {
        remove(1);
        if (videoDropped && mounts.interactive()) enabled = false;
    }
    const bool serialDropped = serial && !opts.loopbackOnly && !opts.noAutoMount && !serial->attached;
    if (serial && (!cdc || channels != next || serialId != cdcId || serialLink != cdcLink || serialDropped)) {
        remove(2);
        if (serialDropped && mounts.interactive()) cdc = false;
    }
    channels = next;
    const bool needVideo = enabled && !video;
    const bool needSerial = cdc && !next.empty() && !serial;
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
            if (!video && !serial) usb.reset();
            return;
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
        video = mode == "u3v" ? makeU3v(cameraId,camera,opts.root/"runtime"/"genicam.xml") : makeUvc(cameraId,camera);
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
        serialLink = cdcLink;
        serialId = cdcId;
        serial = makeSerial(cdcId,next);
        usb->replace(2,serial);
        try {
            mounts.attach(*usb,distro,2,"serial",serialLink);
        } catch (const std::exception &e) {
            remove(2);
            if (!autoRetry) cdc = false;
            record(e);
        }
    }
    if (!video && !serial && !enabled && !(cdc && !channels.empty())) usb.reset();
}
Json Sensors::describe() {
    auto live = camera.settings(&revision);
    auto videoId = identity(1,channels), cdcId = identity(2,channels);
    Json nodes = Json::array();
    auto now = Clock::now();
    double seconds = std::chrono::duration<double>(now-lastRates).count();
    auto &names = mounts.nodes(2);
    if (serial && (serial->attached || opts.loopbackOnly || opts.noAutoMount)) for (auto &c : channels) {
        std::lock_guard lock(c->mutex);
        auto &rate = rates[c.get()];
        if (seconds >= .25) {
            rate.tx = (c->delivered-rate.sent)/seconds;
            rate.rx = (c->accepted-rate.received)/seconds;
            rate.sent = c->delivered; rate.received = c->accepted;
        }
        auto index = nodes.size();
        nodes.push_back({{"boardName",c->board},{"peripheralName","CDC"+to_string(c->endpoint)},
            {"devicePath",index<names.size() ? names[index] : "/dev/ttyACM"+to_string(index)},
            {"opened",c->connected},{"txBytesPerSec",rate.tx},{"rxBytesPerSec",rate.rx}});
    }
    if (seconds >= .25) lastRates = now;
    auto mode = field(settings,"cameraMode","hikvision-u3v");
    Json value = {{"enabled",bool(video)}, {"usbipPort",usb ? usb->port() : 0},{"usbipListening",bool(usb)},
        {"cameraMode",mode},{"cameraWidth",live.width},{"cameraHeight",live.height},{"cameraFps",live.fps},
        {"cameraLiveSettings",{{"width",live.width},{"height",live.height},{"frameRate",live.fps},{"exposureUs",live.exposureUs},
            {"gainDb",live.gainDb},{"autoExposure",live.automatic},{"streaming",live.streaming},{"revision",revision}}},
        {"cameraExposureMs",live.exposureUs*.001},{"cameraGainDb",live.gainDb},{"cameraNodes",mounts.nodes(1)},
        {"cameraVendorProduct",videoId.vidPid},{"cameraModelName",videoId.product},{"cameraSerialNumber",videoId.serial},
        {"cameraCustomName",videoId.user},{"cameraDeviceName",mode == "hikvision-u3v" ? videoId.vendor : videoId.product},
        {"cameraSymlink",field(settings,"cameraSymlink")},{"selectedWslDistro",distro},{"availableWslDistros",distros},
        {"serialNodes",nodes},{"cdcSerialAttached",serial && serial->attached},{"cdcSerialEnabled",cdc},
        {"serialVendorProduct",cdcId.vidPid},{"serialDeviceName",cdcId.product},{"serialSerialNumber",cdcId.serial},
        {"serialSymlink",field(settings,"serialSymlink")},{"lastError",error.empty() ? Json(nullptr) : Json(error)},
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
    occupied = (video && video->attached) || (serial && serial->attached) || (lidar && lidar->inUse());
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
        Channels next;
        bool rebound = false;
        {
            std::unique_lock lock(gate);
            if (commands.empty()) wake.wait_for(lock,video || serial || lidar ? 12ms : 250ms);
            if (stop.stop_requested()) break;
            if (!commands.empty()) { cmd = std::move(commands.front()); commands.pop_front(); }
            next = desired;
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
        bool changed = rebound || channels != next;
        bool due = Clock::now() >= nextStatus;
        if (cmd.type.empty() && !changed && !due && revision == current) continue;
        const bool touchesLidar = cmd.type == "sensors.configure" &&
            (cmd.payload.contains("mid360SourceHost") || cmd.payload.contains("mid360TargetHost") ||
             cmd.payload.contains("mid360TargetPort") || cmd.payload.contains("mid360UdpEnabled") ||
             cmd.payload.contains("lidarNoiseMm"));
        try {
            if (!cmd.type.empty()) error.clear();
            if (touchesLidar) lidarError.clear();
            if (rebound && lidar) stopLidar();
            if (cmd.type == "sensors.wslList") list();
            if (cmd.type == "sensors.configure") update(cmd.payload);
            const bool activeWork = video || serial || lidar || enabled || (cdc && !next.empty()) || lidarEnabled;
            if (changed || !cmd.type.empty() || (due && activeWork && Clock::now()>=nextRetry)) {
                string failure;
                if (!lidarEnabled && lidar) stopLidar();
                reconcile(next,failure);
                try {
                    syncLidar();
                } catch (const std::exception &e) {
                    auto message = trim(e.what());
                    if (message.empty()) message = "MID-360 failed";
                    log.write("SENSORS",message,true);
                    lidarError = message;
                    failure = std::move(message);
                    lidarEnabled = false;
                    if (field(settings,"mid360UdpEnabled",false)) {
                        settings["mid360UdpEnabled"] = false;
                        atomicWrite(file,settings.dump(2));
                    }
                }
                if (!usb && !lidar) mounts.hold(distro,false);
                if (!failure.empty()) {
                    error = std::move(failure);
                    nextRetry = Clock::now()+3s;
                } else {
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
}
} // namespace sm
