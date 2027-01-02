#include "sensor_config.hpp"
#include "lidar.hpp"
#include "usbip.hpp"
#include "core/socket.hpp"
#include <cstdio>

namespace sm {
namespace {
string printable(string value, const string &fallback = {}) {
    auto result = trim(value);
    if (result.empty()) return fallback;
    require(result.size() <= 63 &&
                std::all_of(result.begin(), result.end(), [](unsigned char c) { return c >= 32 && c < 127; }),
            "Invalid USB identity");
    return result;
}

string descriptorText(const Json &fw, const char *key, const string &fallback) {
    auto text = field(fw, key);
    std::erase_if(text, [](unsigned char c) { return c < 32 || c >= 127; });
    return printable(text.substr(0, 63), fallback);
}

string vidPid(const string &value, const string &fallback) {
    if (value.empty()) return fallback;
    auto parts = split(lower(trim(value)), ':');
    require(parts.size() == 2, "Invalid USB VID:PID");
    for (auto &p : parts) {
        require(p.size() == 4 && p != "0000" && p.find_first_not_of("0123456789abcdef") == string::npos,
                "Invalid USB VID:PID");
    }
    return parts[0] + ":" + parts[1];
}

bool validChannelKey(string_view key) {
    const auto sep = key.find(":CDC");
    return sep != key.npos && identifier(key.substr(0, sep)) && key.size() == sep + 5 &&
           key.back() >= '1' && key.back() <= '7';
}

string safeDevLink(const string &value) {
    auto cleaned = trim(value);
    if (!cleaned.empty()) {
        require(cleaned.size() <= 128, "Invalid Linux symlink path");
        usbip::validateLink(cleaned);
    }
    return cleaned;
}

void applySerialConfigs(Json &configs, const Json &patch) {
    require(patch.is_object(), "Invalid serialConfigs");
    for (auto &[key, raw] : patch.items()) {
        require(validChannelKey(key), "Invalid serial channel key");
        if (raw.is_null()) {
            configs.erase(key);
            continue;
        }
        require(raw.is_object(), "Invalid serial channel config");
        auto &entry = configs[key];
        if (entry.is_null()) entry = Json::object();
        if (raw.contains("vendorProduct")) entry["vendorProduct"] = vidPid(field(raw, "vendorProduct"), "");
        if (raw.contains("deviceName")) entry["deviceName"] = printable(field(raw, "deviceName"));
        if (raw.contains("serialNumber")) entry["serialNumber"] = printable(field(raw, "serialNumber"));
        if (raw.contains("symlink")) entry["symlink"] = safeDevLink(field(raw, "symlink"));
    }
    require(configs.size() <= 32, "Too many serial channel configs");
}

void validateSymlinks(const Json &configs, const string &cameraLink) {
    std::set<string> usedSerialLinks;
    for (const auto &[key, entry] : configs.items()) {
        if (!entry.is_object() || !entry.contains("symlink")) continue;
        const auto link = field(entry, "symlink");
        if (link.empty()) continue;
        require(usedSerialLinks.insert(link).second, "Duplicate serial symlink: " + link);
        require(cameraLink.empty() || link != cameraLink, "Duplicate serial symlink: " + link);
    }
}
} // namespace

string SensorSettings::channelKey(const Cdc &c) {
    return c.board + ":CDC" + to_string(c.endpoint);
}

Json SensorSettings::serialConfigs() const {
    return data.contains("serialConfigs") && data.at("serialConfigs").is_object()
        ? data.at("serialConfigs") : Json::object();
}

UsbId SensorSettings::cameraIdentity() const {
    if (cameraMode() == "hikvision-u3v") {
        return {"2bdf:0001", "Hikrobot", field(data, "hikModel", "MV-CS016-10UC"),
                field(data, "hikSerial", "DA0000001"), field(data, "hikUser")};
    }
    return {field(data, "uvcVidPid", "0c45:6366"), "Generic",
            field(data, "uvcProduct", "USB Camera"), field(data, "uvcSerial", "200901010001")};
}

UsbId SensorSettings::serialIdentity(const Cdc *channel) const {
    UsbId id{"0483:5740", "STMicroelectronics", "STM32 Virtual ComPort", "00000000001A"};
    if (!channel) return id;
    {
        std::lock_guard lock(channel->mutex);
        auto &fw = channel->descriptor;
        if (field(fw, "vid", 0) && field(fw, "pid", 0)) {
            char text[10];
            std::snprintf(text, sizeof(text), "%04x:%04x", field(fw, "vid", 0u), field(fw, "pid", 0u));
            id.vidPid = text;
            id.vendor = descriptorText(fw, "vendor", id.vendor);
            id.product = descriptorText(fw, "product", id.product);
            id.serial = descriptorText(fw, "serial", id.serial);
        }
    }
    const auto key = channelKey(*channel);
    if (data.contains("serialConfigs") && data.at("serialConfigs").is_object()) {
        auto it = data.at("serialConfigs").find(key);
        if (it != data.at("serialConfigs").end() && it->is_object()) {
            id.vidPid = vidPid(field(*it, "vendorProduct"), id.vidPid);
            id.product = printable(field(*it, "deviceName"), id.product);
            id.serial = printable(field(*it, "serialNumber"), id.serial);
        }
    }
    return id;
}

string SensorSettings::serialLinkFor(const Cdc &channel) const {
    const auto key = channelKey(channel);
    if (data.contains("serialConfigs") && data.at("serialConfigs").is_object()) {
        auto it = data.at("serialConfigs").find(key);
        if (it != data.at("serialConfigs").end() && it->is_object() && it->contains("symlink"))
            return field(*it, "symlink");
    }
    return {};
}

std::vector<SerialPlanEntry> SensorSettings::planSerial(const Channels &channels) const {
    if (channels.empty()) return {};
    require(channels.size() <= 7, "Invalid CDC channel count");
    const auto cameraLink = cameraSymlink();
    std::vector<UsbId> ids;
    Strings links;
    ids.reserve(channels.size());
    links.reserve(channels.size());
    std::set<string> usedLinks;
    for (size_t i = 0; i < channels.size(); ++i) {
        ids.push_back(serialIdentity(channels[i].get()));
        auto link = serialLinkFor(*channels[i]);
        if (!link.empty()) {
            require(usedLinks.insert(link).second, "Duplicate serial symlink: " + link);
            require(cameraLink.empty() || link != cameraLink, "Duplicate serial symlink: " + link);
        }
        links.push_back(std::move(link));
    }
    bool unified = std::all_of(ids.begin() + 1, ids.end(), [&](const UsbId &id) { return id == ids.front(); });
    std::vector<SerialPlanEntry> plan;
    if (unified) {
        plan.push_back({2, ids.front(), channels, std::move(links)});
    } else {
        plan.reserve(channels.size());
        for (size_t i = 0; i < channels.size(); ++i)
            plan.push_back({uint8_t(2 + i), ids[i], {channels[i]}, {links[i]}});
    }
    return plan;
}

SensorSettings::UpdateResult SensorSettings::applyPatch(const Json &p, const UpdateContext &ctx) const {
    Json next = data.is_object() ? data : Json::object();
    // Drop retired single-serial keys cleanly instead of maintaining a dual-track fallback.
    for (auto retired : {"serialSymlink", "serialVendorProduct", "serialDeviceName", "serialSerialNumber"})
        next.erase(retired);

    auto mode = field(p, "cameraMode", field(next, "cameraMode", "hikvision-u3v"));
    require(mode == "hikvision-u3v" || mode == "uvc-mjpeg", "Invalid camera mode");
    next["cameraMode"] = mode;
    for (auto name : {"enabled", "cdcSerialEnabled", "mid360UdpEnabled"})
        next[name] = field(p, name, field(next, name, false));
    next["cameraSymlink"] = safeDevLink(field(p, "cameraSymlink", field(next, "cameraSymlink")));
    for (auto name : {"selectedWslDistro", "mid360TargetHost", "mid360SourceHost"}) {
        auto value = trim(field(p, name, field(next, name)));
        require(value.size() <= 128, "Sensor option too long");
        next[name] = value;
    }

    auto &configs = next["serialConfigs"];
    if (configs.is_null()) configs = Json::object();
    if (p.empty() && !configs.empty()) {
        Json checked = Json::object();
        applySerialConfigs(checked, configs);
        configs = std::move(checked);
    }
    if (p.contains("serialConfigs") && !p.at("serialConfigs").is_null())
        applySerialConfigs(configs, p.at("serialConfigs"));
    validateSymlinks(configs, field(next, "cameraSymlink"));

    const bool hik = mode == "hikvision-u3v";
    if (hik) {
        next["hikModel"] = printable(field(p, "cameraModelName", field(next, "hikModel")), "MV-CS016-10UC");
        next["hikSerial"] = printable(field(p, "cameraSerialNumber", field(next, "hikSerial")), "DA0000001");
        next["hikUser"] = printable(field(p, "cameraCustomName", field(next, "hikUser")));
    } else {
        next["uvcProduct"] = printable(field(p, "cameraDeviceName", field(p, "cameraModelName", field(next, "uvcProduct"))),
                                       "USB Camera");
        next["uvcSerial"] = printable(field(p, "cameraSerialNumber", field(next, "uvcSerial")), "200901010001");
        next["uvcVidPid"] = vidPid(field(p, "cameraVendorProduct", field(next, "uvcVidPid")), "0c45:6366");
    }

    const auto current = ctx.currentCamera;
    auto config = current;
    config.width = field(p, "cameraWidth", ctx.initialized ? current.width : field(next, "cameraWidth", 1440)) & ~1;
    config.height = field(p, "cameraHeight", ctx.initialized ? current.height : field(next, "cameraHeight", 1080)) & ~1;
    config.fps = field(p, "cameraFps", ctx.initialized ? current.fps : field(next, "cameraFps", 120));
    config.exposureUs = field(p, "cameraExposureMs",
                              ctx.initialized ? current.exposureUs * .001 : field(next, "cameraExposureMs", 2.)) * 1000;
    config.gainDb = field(p, "cameraGainDb", ctx.initialized ? current.gainDb : field(next, "cameraGainDb", 0.));
    require(config.valid(), "Invalid camera settings");
    for (auto name : {"cameraWidth", "cameraHeight", "cameraFps", "cameraExposureMs", "cameraGainDb"})
        if (p.contains(name) && !p.at(name).is_null()) next[name] = p.at(name);

    next["lidarNoiseMm"] = std::clamp(field(p, "lidarNoiseMm", field(next, "lidarNoiseMm", 0.)), 0., 50.);
    next["mid360TargetPort"] = field(p, "mid360TargetPort", field(next, "mid360TargetPort", 56301));
    require(next.at("mid360TargetPort") > 0 && next.at("mid360TargetPort") <= 65535, "Invalid LiDAR destination port");
    if (auto target = field(next, "mid360TargetHost"); !target.empty())
        require(usableUnicastV4(parseIpv4(target, "Invalid LiDAR destination IPv4 address")), "Invalid LiDAR target IP");
    if (auto host = field(next, "mid360SourceHost"); !host.empty())
        require(usableUnicastV4(parseIpv4(host, "Invalid LiDAR source IP")), "Invalid LiDAR source IP");

    const int requestedPort = ctx.ephemeralSensors ? 0 : field(p, "usbipPort", ctx.currentWantedPort);
    require(unsigned(requestedPort) <= 65535, "Invalid USB/IP port");
    auto selected = trim(field(p, "selectedWslDistro",
                               ctx.currentDistro.empty() ? field(next, "selectedWslDistro") : ctx.currentDistro));
    if (selected.empty() && !ctx.availableDistros.empty()) selected = ctx.availableDistros.front();
    next["selectedWslDistro"] = selected;

    SensorSettings candidate{next};
    if (!ctx.activeChannels.empty()) (void)candidate.planSerial(ctx.activeChannels);

    // Commit the enable flag only after the new route binds successfully.
    if (field(next, "mid360UdpEnabled", false) &&
        (!ctx.lidarActive || selected != ctx.currentDistro ||
         ctx.activeLidarTarget != field(next, "mid360TargetHost") ||
         ctx.activeLidarSource != field(next, "mid360SourceHost") ||
         ctx.activeLidarPort != field(next, "mid360TargetPort", 56301)) &&
        !p.empty()) {
        next["mid360UdpEnabled"] = false;
    }

    UpdateResult result;
    result.shouldPersist = next != data && !p.empty();
    result.next = SensorSettings{std::move(next)};
    result.distro = selected;
    result.wantedPort = requestedPort;
    result.restartTransports = selected != ctx.currentDistro ||
                               (ctx.usbListening && requestedPort && requestedPort != ctx.currentWantedPort &&
                                ctx.activeUsbPort != requestedPort);
    result.enabled = field(p, "enabled", ctx.enabled);
    result.cdc = field(p, "cdcSerialEnabled", ctx.cdc);
    result.lidarEnabled = field(p, "mid360UdpEnabled", ctx.lidarEnabled);
    result.remountCamera = !hik && (config.width != current.width || config.height != current.height);
    result.cameraConfig = config;
    result.cameraConfigChanged = config != current;
    return result;
}
} // namespace sm
