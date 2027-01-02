#include "bridge.hpp"
#include "usbip.hpp"
#include "core/socket.hpp"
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
bool validChannelKey(string_view key) {
    const auto sep = key.find(":CDC");
    return sep != key.npos && identifier(key.substr(0,sep)) && key.size() == sep+5 &&
           key.back() >= '1' && key.back() <= '7';
}
string safeDevLink(const string &value) {
    auto cleaned = trim(value);
    if (!cleaned.empty()) {
        require(cleaned.size() <= 128,"Invalid Linux symlink path");
        usbip::validateLink(cleaned);
    }
    return cleaned;
}
void applySerialConfigs(Json &configs, const Json &patch, bool loading = false) {
    require(patch.is_object(),"Invalid serialConfigs");
    std::set<string> batchLinks;
    for (auto &[key, raw] : patch.items()) {
        require(validChannelKey(key),"Invalid serial channel key");
        if (raw.is_null()) { configs.erase(key); continue; }
        require(raw.is_object(),"Invalid serial channel config");
        auto &entry = configs[key];
        if (entry.is_null()) entry = Json::object();
        if (raw.contains("vendorProduct")) entry["vendorProduct"] = vidPid(field(raw,"vendorProduct"),"");
        if (raw.contains("deviceName")) entry["deviceName"] = printable(field(raw,"deviceName"));
        if (raw.contains("serialNumber")) entry["serialNumber"] = printable(field(raw,"serialNumber"));
        if (raw.contains("symlink")) {
            auto link = safeDevLink(field(raw,"symlink"));
            if (!loading && !link.empty()) require(batchLinks.insert(link).second,"Duplicate serial symlink: " + link);
            entry["symlink"] = std::move(link);
        }
    }
    require(configs.size() <= 32,"Too many serial channel configs");
}
}
string Sensors::channelKey(const Cdc &c) { return c.board + ":CDC" + to_string(c.endpoint); }
void Sensors::update(const Json &p) {
    auto next = settings;
    auto mode = field(p,"cameraMode",field(next,"cameraMode","hikvision-u3v"));
    require(mode == "hikvision-u3v" || mode == "uvc-mjpeg","Invalid camera mode");
    next["cameraMode"] = mode;
    for (auto name : {"enabled","cdcSerialEnabled","mid360UdpEnabled"}) next[name] = field(p,name,field(next,name,false));
    for (auto name : {"cameraSymlink","serialSymlink"}) next[name] = safeDevLink(field(p,name,field(next,name)));
    for (auto name : {"selectedWslDistro","mid360TargetHost","mid360SourceHost"}) {
        auto value = trim(field(p,name,field(next,name)));
        require(value.size()<=128,"Sensor option too long");
        next[name] = value;
    }
    for (auto name : {"serialDeviceName","serialSerialNumber"}) next[name] = printable(field(p,name,field(next,name)));
    next["serialVendorProduct"] = vidPid(field(p,"serialVendorProduct",field(next,"serialVendorProduct")),"");
    auto &configs = next["serialConfigs"];
    if (configs.is_null()) configs = Json::object();
    if (p.empty() && !configs.empty()) {
        Json checked = Json::object();
        applySerialConfigs(checked,configs,true);
        configs = std::move(checked);
    }
    if (p.contains("serialConfigs") && !p.at("serialConfigs").is_null())
        applySerialConfigs(configs,p.at("serialConfigs"));
    const auto legacyLink = field(next,"serialSymlink");
    if (!legacyLink.empty()) usbip::linkPaths(legacyLink,7);
    const auto &portList = channels.empty() ? declaredChannels : channels;
    if (!portList.empty()) (void)planSerial(portList,next);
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
    if (auto target = field(next,"mid360TargetHost"); !target.empty())
        require(usableUnicastV4(parseIpv4(target,"Invalid LiDAR destination IPv4 address")), "Invalid LiDAR target IP");
    if (auto host = field(next,"mid360SourceHost"); !host.empty())
        require(usableUnicastV4(parseIpv4(host,"Invalid LiDAR source IP")), "Invalid LiDAR source IP");
    int requested = opts.ephemeralSensors ? 0 : field(p,"usbipPort",wantedPort);
    require(unsigned(requested)<=65535,"Invalid USB/IP port");
    auto selected = trim(field(p,"selectedWslDistro",distro.empty() ? field(next,"selectedWslDistro") : distro));
    if (selected.empty() && !distros.empty()) selected = distros.front();
    next["selectedWslDistro"] = selected;
    // Commit the enable flag only after the new route binds successfully.
    if (field(next,"mid360UdpEnabled",false) && (!lidar || selected != distro ||
        target != field(next,"mid360TargetHost") || sourceHost != field(next,"mid360SourceHost") ||
        destination != field(next,"mid360TargetPort",56301)) && !p.empty()) next["mid360UdpEnabled"] = false;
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
    auto expanded = usbip::linkPaths(legacy,total);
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
} // namespace sm
