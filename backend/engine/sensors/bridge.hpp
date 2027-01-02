#pragma once
#include "mount.hpp"
#include "lidar.hpp"

namespace sm {
class Sensors {
public:
    struct Command {
        string peer, type;
        Json id, payload;
        std::shared_ptr<std::atomic<bool>> valid;
        Clock::time_point created = Clock::now();
    };
    struct Response { string peer, type; Json id, payload; };
private:
    const Options &opts;
    Log &log;
    const fs::path file;
    Timing timing;
    Mounts mounts;
    struct SerialSlot {
        uint8_t bus = 2;
        UsbId id;
        Channels channels;
        Strings symlinks;
        DevicePtr device;
    };
    DevicePtr video;
    std::vector<SerialSlot> serials;
    std::unique_ptr<UsbServer> usb;
    Channels channels, declaredChannels;
    UsbId cameraId;
    string distro, error, lidarError, protocol, videoLink;
    Strings distros;
    Json settings = Json::object();
    bool enabled = false, cdc = false;
    int wantedPort;
    struct Traffic {
        uint64_t sent = 0, received = 0;
        double tx = 0, rx = 0;
    };
    std::map<const Cdc *,Traffic> rates;
    Clock::time_point lastRates{}, nextRetry{}, nextStatus{};
    uint64_t revision = 0;
    std::mutex gate;
    std::condition_variable wake;
    std::deque<Command> commands;
    std::deque<Response> responses;
    Channels desired, desiredDeclared;
    std::shared_ptr<Scanner> requestedSource, source;
    Json requestedMounts, lidarMounts;
    std::set<string> paired;
    bool peersChanged = false;
    LidarRoute route;
    bool routeOpen = false;
    std::shared_ptr<Lidar> lidar;
    bool lidarEnabled = false;
    string target, sourceHost;
    int destination = 0;
    Json snapshot;
    std::atomic<int> port{0};
    std::atomic<bool> occupied{false};
    std::jthread thread;
    void loop(std::stop_token stop);
    void update(const Json &p);
    void ensureWsl();
    bool reconcile(const Channels &next, string &failure);
    void syncLidar();
    void stopLidarWorker();
    void stopLidar();
    void publish(const Command &cmd);
    void list();
    void remove(int bus);
    void removeSerials();
    static string channelKey(const Cdc &c);
    UsbId cameraIdentity() const;
    UsbId serialIdentity(const Cdc *channel, const Json &cfg) const;
    string serialLinkFor(const Cdc &channel, size_t index, size_t total, const Json &cfg) const;
    std::vector<SerialSlot> planSerial(const Channels &next, const Json &cfg) const;
    Json describe();
public:
    CameraStream camera;
    Sensors(const Options &opts, Log &log);
    ~Sensors();
    void request(Command command);
    void bind(Channels next, Channels declared, std::shared_ptr<Scanner> source, Json mounts);
    void peers(std::set<string> addresses);
    void submit(Scan scan);
    Json status();
    std::deque<Response> poll();
    int usbPort() const { return port; }
    bool busy() const { return occupied; }
};
} // namespace sm
