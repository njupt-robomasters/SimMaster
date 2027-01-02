#pragma once
#include "mount.hpp"
#include "sensor_config.hpp"

namespace sm {
class UsbBridge {
public:
    struct Traffic {
        uint64_t sent = 0, received = 0;
        double tx = 0, rx = 0;
        bool initialized = false;
        void sample(uint64_t delivered, uint64_t accepted, double seconds);
    };
    struct SerialSlot {
        uint8_t bus = 2;
        UsbId id;
        Channels channels;
        Strings symlinks;
        DevicePtr device;
        std::vector<Traffic> traffic;
        bool matches(const SerialPlanEntry &plan) const {
            return bus == plan.bus && id == plan.id && channels == plan.channels && symlinks == plan.symlinks;
        }
    };
private:
    const Options &opts;
    Log &log;
    Timing &timing;
    Mounts &mounts;
    CameraStream &camera;
    DevicePtr video;
    std::vector<SerialSlot> serials;
    std::unique_ptr<UsbServer> usb;
    Channels appliedChannels;
    UsbId cameraId;
    string protocol, videoLink;
    bool enabled = false, cdc = false;
    bool serialRetryPaused = false;
    int wantedPort = 3241;
    Clock::time_point lastRates{};
public:
    UsbBridge(const Options &opts, Log &log, Timing &timing, Mounts &mounts, CameraStream &camera);
    void setFlags(bool nextEnabled, bool nextCdc, int nextPort);
    void clearRetryPause() { serialRetryPaused = false; }
    void applyCameraSettings(CameraSettings config, bool hik, bool remount);
    void removeCamera();
    void removeSerials();
    void resetAll();
    bool reconcile(const Channels &next, const SensorSettings &settings, const string &distro,
                   const std::function<void()> &ensureWsl, string &failure);
    void writeStatus(Json &value, const SensorSettings &settings, const CameraSettings &live, uint64_t camRevision,
                     const Channels &declaredChannels = {});

    bool cameraEnabled() const { return enabled; }
    bool cdcEnabled() const { return cdc; }
    bool listening() const { return bool(usb); }
    int port() const { return usb ? usb->port() : 0; }
    int targetPort() const { return wantedPort; }
    bool hasActiveWork(const Channels &desired) const;
    bool hasDevices() const { return bool(video) || !serials.empty(); }
    bool occupied() const;
    bool channelsDiffer(const Channels &desired) const { return appliedChannels != desired; }
    const Channels &channels() const { return appliedChannels; }
};
} // namespace sm
