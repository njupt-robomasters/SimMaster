#pragma once
#include "lidar_manager.hpp"
#include "usb_manager.hpp"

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
    std::mutex gate;
    std::condition_variable wake;
    SensorSettings settings;
    string distro, error;
    Strings distros;
    Clock::time_point nextRetry{}, nextStatus{};
    uint64_t camRevision = 0, camUrgentRevision = 0;
    bool initialized = false;
    std::deque<Command> commands;
    std::deque<Response> responses;
    Channels desired, desiredDeclared, declaredChannels;
    std::shared_ptr<Scanner> requestedSource;
    Json requestedMounts;
    std::set<string> paired;
    bool peersChanged = false;
    Json snapshot;
    std::atomic<int> port{0};
    std::atomic<bool> occupied{false};
public:
    CameraStream camera;
private:
    UsbBridge usbBridge;
    LidarController lidarCtrl;
    std::jthread thread;

    void loop(std::stop_token stop);
    void update(const Json &p);
    void ensureWsl();
    void publish(const Command &cmd);
    void list();
    Json describe();
public:
    static bool canBridgeSensors(const Options &opts);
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
