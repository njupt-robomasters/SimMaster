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
string channelKey(const Cdc &c) { return c.board + ":CDC" + to_string(c.endpoint); }
bool validChannelKey(string_view key) {
    const auto sep = key.find(":CDC");
    if (sep == string_view::npos || sep == 0) return false;
    if (!identifier(key.substr(0,sep))) return false;
    auto num = key.substr(sep+4);
    if (num.empty() || num.size() > 2 || num.find_first_not_of("0123456789") != string_view::npos) return false;
    int index = std::stoi(string(num));
    return index >= 1 && index <= 7 && num == to_string(index);
}
string safeDevLink(const string &value) {
    auto cleaned = trim(value);
    if (cleaned.empty()) return {};
    require(cleaned.size() <= 128 && cleaned.starts_with("/dev/"),"Invalid Linux symlink path");
    auto rest = string_view(cleaned).substr(5);
    require(!rest.empty() && rest != "." && rest != ".." && cleaned.find("..") == string::npos,
            "Invalid Linux symlink path");
    for (unsigned char c : rest) {
        bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
            c == '.' || c == '_' || c == '-';
        require(ok,"Invalid Linux symlink path");
    }
    return cleaned;
}
Strings expandLegacySymlinks(const string &base, size_t count) {
    if (base.empty() || !count) return {};
    if (count == 1) return {base};
    size_t digits = base.size();
    while (digits > 5 && base[digits-1] >= '0' && base[digits-1] <= '9') --digits;
    Strings out;
    out.reserve(count);
    if (digits < base.size()) {
        auto stem = base.substr(0,digits);
        int start = std::stoi(base.substr(digits));
        for (size_t i=0; i<count; ++i) out.push_back(stem + to_string(start + int(i)));
    } else {
        for (size_t i=0; i<count; ++i) out.push_back(base + to_string(i));
    }
    return out;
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
    auto port = field(settings,"mid360TargetPort",56301);
    if (!requested.empty() && !asio::ip::make_address_v4(requested).is_loopback()) {
        bool allowed;
        { std::lock_guard lock(gate); allowed = paired.contains(requested); }
        if (!allowed) {
            stopLidar();
            lidarEnabled = false;
            throw std::runtime_error("MID-360 requires a paired LAN peer");
        }
    }
    if (requested.empty()) ensureWsl();
    if (lidar && (target!=requested || port!=destination)) stopLidar();
    if (!lidar) {
        target = requested;
        destination = port;
        try {
            route.open(distro,target,opts.ephemeralSensors);
            auto next = std::make_shared<Lidar>(log,route,port,opts.ephemeralSensors,lidarMounts,source);
            std::lock_guard lock(gate);
            lidar = std::move(next);
        } catch (...) { route.close(log); throw; }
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
void Sensors::update(const Json &p) {
    auto next = settings;
    auto mode = field(p,"cameraMode",field(next,"cameraMode","hikvision-u3v"));
    require(mode == "hikvision-u3v" || mode == "uvc-mjpeg","Invalid camera mode");
    next["cameraMode"] = mode;
    for (auto name : {"enabled","cdcSerialEnabled","mid360UdpEnabled"}) next[name] = field(p,name,field(next,name,false));
    for (auto name : {"cameraSymlink","serialSymlink"}) next[name] = safeDevLink(field(p,name,field(next,name)));
    for (auto name : {"selectedWslDistro","mid360TargetHost"}) {
        auto value = trim(field(p,name,field(next,name)));
        require(value.size()<=128,"Sensor option too long");
        next[name] = value;
    }
    for (auto name : {"serialDeviceName","serialSerialNumber"}) next[name] = printable(field(p,name,field(next,name)));
    next["serialVendorProduct"] = vidPid(field(p,"serialVendorProduct",field(next,"serialVendorProduct")),"");
    Json serialConfigs = Json::object();
    if (next.contains("serialConfigs") && next.at("serialConfigs").is_object()) {
        for (auto &[key, raw] : next.at("serialConfigs").items()) {
            if (!validChannelKey(key) || !raw.is_object()) continue;
            Json entry = Json::object();
            if (raw.contains("vendorProduct")) entry["vendorProduct"] = vidPid(field(raw,"vendorProduct"),"");
            if (raw.contains("deviceName")) entry["deviceName"] = printable(field(raw,"deviceName"));
            if (raw.contains("serialNumber")) entry["serialNumber"] = printable(field(raw,"serialNumber"));
            if (raw.contains("symlink")) entry["symlink"] = safeDevLink(field(raw,"symlink"));
            serialConfigs[key] = std::move(entry);
        }
    }
    if (p.contains("serialConfigs") && !p.at("serialConfigs").is_null()) {
        require(p.at("serialConfigs").is_object(),"Invalid serialConfigs");
        std::set<string> batchLinks;
        for (auto &[key, raw] : p.at("serialConfigs").items()) {
            require(validChannelKey(key),"Invalid serial channel key");
            if (raw.is_null()) { serialConfigs.erase(key); continue; }
            require(raw.is_object(),"Invalid serial channel config");
            Json entry = serialConfigs.contains(key) && serialConfigs.at(key).is_object() ? serialConfigs.at(key) : Json::object();
            if (raw.contains("vendorProduct")) entry["vendorProduct"] = vidPid(field(raw,"vendorProduct"),"");
            if (raw.contains("deviceName")) entry["deviceName"] = printable(field(raw,"deviceName"));
            if (raw.contains("serialNumber")) entry["serialNumber"] = printable(field(raw,"serialNumber"));
            if (raw.contains("symlink")) {
                auto link = safeDevLink(field(raw,"symlink"));
                if (!link.empty()) require(batchLinks.insert(link).second,"Duplicate serial symlink: " + link);
                entry["symlink"] = std::move(link);
            }
            serialConfigs[key] = std::move(entry);
        }
        require(serialConfigs.size() <= 32,"Too many serial channel configs");
    }
    next["serialConfigs"] = std::move(serialConfigs);
    if (!channels.empty()) (void)planSerial(channels,next);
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
    if (auto target = field(next,"mid360TargetHost"); !target.empty()) asio::ip::make_address_v4(target);
    int requested = opts.ephemeralSensors ? 0 : field(p,"usbipPort",wantedPort);
    require(unsigned(requested)<=65535,"Invalid USB/IP port");
    auto selected = trim(field(p,"selectedWslDistro",distro.empty() ? field(next,"selectedWslDistro") : distro));
    if (selected.empty() && !distros.empty()) selected = distros.front();
    next["selectedWslDistro"] = selected;
    if (next != settings && !p.empty()) atomicWrite(file,next.dump(2));
    if (selected != distro || (usb && requested && requested != wantedPort && usb->port()!=requested)) {
        stopLidar(); remove(1); removeSerials(); usb.reset(); mounts.hold(distro,false);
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
UsbId Sensors::cameraIdentity() const {
    if (field(settings,"cameraMode","hikvision-u3v") == "hikvision-u3v")
        return {"2bdf:0001","Hikrobot",field(settings,"hikModel","MV-CS016-10UC"),field(settings,"hikSerial","DA0000001"),field(settings,"hikUser")};
    return {field(settings,"uvcVidPid","0c45:6366"),"Generic",field(settings,"uvcProduct","USB Camera"),field(settings,"uvcSerial","200901010001")};
}
UsbId Sensors::serialIdentity(const Cdc *channel, const Json &cfg) const {
    UsbId id{"0483:5740","STMicroelectronics","STM32 Virtual ComPort","00000000001A"};
    const Json *overrideCfg = nullptr;
    if (channel) {
        {
            std::lock_guard lock(channel->mutex);
            auto &fw = channel->descriptor;
            if (field(fw,"vid",0) && field(fw,"pid",0)) {
                char text[10];
                std::snprintf(text,sizeof(text),"%04x:%04x",field(fw,"vid",0u),field(fw,"pid",0u));
                id.vidPid = text;
                id.vendor = descriptorText(fw,"vendor",id.vendor);
                id.product = descriptorText(fw,"product",id.product);
                id.serial = descriptorText(fw,"serial",id.serial);
            }
        }
        const auto key = channelKey(*channel);
        if (cfg.contains("serialConfigs") && cfg.at("serialConfigs").is_object()) {
            auto it = cfg.at("serialConfigs").find(key);
            if (it != cfg.at("serialConfigs").end() && it->is_object()) overrideCfg = &(*it);
        }
    }
    auto pick = [&](const char *perKey, const char *legacyKey) -> string {
        if (overrideCfg && overrideCfg->contains(perKey)) return field(*overrideCfg,perKey);
        return field(cfg,legacyKey);
    };
    id.vidPid = vidPid(pick("vendorProduct","serialVendorProduct"),id.vidPid);
    id.product = printable(pick("deviceName","serialDeviceName"),id.product);
    id.serial = printable(pick("serialNumber","serialSerialNumber"),id.serial);
    return id;
}
string Sensors::serialLinkFor(const Cdc &channel, size_t index, size_t total, const Json &cfg) const {
    const auto key = channelKey(channel);
    if (cfg.contains("serialConfigs") && cfg.at("serialConfigs").is_object()) {
        auto it = cfg.at("serialConfigs").find(key);
        if (it != cfg.at("serialConfigs").end() && it->is_object() && it->contains("symlink"))
            return field(*it,"symlink");
    }
    auto legacy = field(cfg,"serialSymlink");
    if (legacy.empty()) return {};
    auto expanded = expandLegacySymlinks(legacy,total);
    return index < expanded.size() ? expanded[index] : string{};
}
std::vector<Sensors::SerialSlot> Sensors::planSerial(const Channels &next, const Json &cfg) const {
    if (next.empty()) return {};
    require(next.size() <= 7,"Invalid CDC channel count");
    std::vector<UsbId> ids;
    Strings links;
    ids.reserve(next.size());
    links.reserve(next.size());
    std::set<string> usedLinks;
    for (size_t i=0; i<next.size(); ++i) {
        ids.push_back(serialIdentity(next[i].get(),cfg));
        auto link = serialLinkFor(*next[i],i,next.size(),cfg);
        if (!link.empty()) require(usedLinks.insert(link).second,"Duplicate serial symlink: " + link);
        links.push_back(std::move(link));
    }
    bool unified = std::all_of(ids.begin()+1,ids.end(),[&](const UsbId &id){ return id == ids.front(); });
    std::vector<SerialSlot> plan;
    if (unified) {
        plan.push_back({2,ids.front(),next,std::move(links),{}});
    } else {
        plan.reserve(next.size());
        for (size_t i=0; i<next.size(); ++i)
            plan.push_back({uint8_t(2+i),ids[i],{next[i]},{links[i]},{}});
    }
    return plan;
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
}
Json Sensors::describe() {
    auto live = camera.settings(&revision);
    auto videoId = cameraIdentity();
    auto primarySerialId = serialIdentity(channels.empty() ? nullptr : channels.front().get(),settings);
    auto primarySerialLink = channels.empty() ? field(settings,"serialSymlink")
        : serialLinkFor(*channels.front(),0,channels.size(),settings);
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
    for (size_t i=0; i<channels.size(); ++i) {
        auto &c = *channels[i];
        auto id = serialIdentity(&c,settings);
        auto link = serialLinkFor(c,i,channels.size(),settings);
        ports.push_back({{"key",channelKey(c)},{"boardName",c.board},{"peripheralName","CDC"+to_string(c.endpoint)},
            {"vendorProduct",id.vidPid},{"deviceName",id.product},{"serialNumber",id.serial},{"symlink",link}});
    }
    if (seconds >= .25) lastRates = now;
    const bool allSerialAttached = !serials.empty() &&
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
        {"savedCameraEnabled",field(settings,"enabled",false)},{"savedCdcSerialEnabled",field(settings,"cdcSerialEnabled",false)},
        {"savedMid360UdpEnabled",field(settings,"mid360UdpEnabled",false)},{"mid360UdpEnabled",false},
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
        Channels next;
        bool rebound = false;
        {
            std::unique_lock lock(gate);
            if (commands.empty()) wake.wait_for(lock,video || !serials.empty() || lidar ? 12ms : 250ms);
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
        try {
            if (!cmd.type.empty()) error.clear();
            if (rebound && lidar) stopLidar();
            if (cmd.type == "sensors.wslList") list();
            if (cmd.type == "sensors.configure") update(cmd.payload);
            const bool activeWork = video || !serials.empty() || lidar || enabled || (cdc && !next.empty()) || lidarEnabled;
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
                    failure = std::move(message);
#ifndef _WIN32
                    lidarEnabled = false;
#endif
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
            log.write("SENSORS",error,true);
            channels = next;
            nextRetry = Clock::now()+3s;
        }
        publish(cmd);
    }
}
} // namespace sm
