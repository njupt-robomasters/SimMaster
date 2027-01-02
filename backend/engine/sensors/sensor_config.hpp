#pragma once
#include "usb.hpp"

namespace sm {
struct SerialPlanEntry {
    uint8_t bus = 2;
    UsbId id;
    Channels channels;
    Strings symlinks;
    bool operator==(const SerialPlanEntry &) const = default;
};

struct SensorSettings {
    Json data = Json::object();

    struct UpdateContext {
        CameraSettings currentCamera;
        bool initialized = false;
        string currentDistro;
        Strings availableDistros;
        int currentWantedPort = 3241;
        int activeUsbPort = 0;
        bool usbListening = false;
        bool ephemeralSensors = false;
        bool enabled = false;
        bool cdc = false;
        bool lidarEnabled = false;
        bool lidarActive = false;
        string activeLidarTarget;
        string activeLidarSource;
        int activeLidarPort = 0;
        Channels activeChannels;
    };

    struct UpdateResult;

    static string channelKey(const Cdc &c);

    string cameraMode() const { return field(data, "cameraMode", "hikvision-u3v"); }
    string cameraSymlink() const { return field(data, "cameraSymlink"); }
    string lidarTargetHost() const { return field(data, "mid360TargetHost"); }
    string lidarSourceHost() const { return field(data, "mid360SourceHost"); }
    int lidarTargetPort() const { return field(data, "mid360TargetPort", 56301); }
    double lidarNoiseMm() const { return field(data, "lidarNoiseMm", 0.); }
    bool savedCameraEnabled() const { return field(data, "enabled", false); }
    bool savedCdcEnabled() const { return field(data, "cdcSerialEnabled", false); }
    bool savedLidarEnabled() const { return field(data, "mid360UdpEnabled", false); }
    Json serialConfigs() const;

    UsbId cameraIdentity() const;
    UsbId serialIdentity(const Cdc *channel) const;
    string serialLinkFor(const Cdc &channel) const;
    std::vector<SerialPlanEntry> planSerial(const Channels &channels) const;
    UpdateResult applyPatch(const Json &patch, const UpdateContext &ctx) const;
};

struct SensorSettings::UpdateResult {
    SensorSettings next;
    CameraSettings cameraConfig;
    bool cameraConfigChanged = false;
    bool remountCamera = false;
    bool restartTransports = false;
    bool shouldPersist = false;
    string distro;
    int wantedPort = 3241;
    bool enabled = false;
    bool cdc = false;
    bool lidarEnabled = false;
};
} // namespace sm
