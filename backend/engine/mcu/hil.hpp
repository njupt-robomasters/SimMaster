#pragma once
#include "referee.hpp"
#include "core/metrics.hpp"
#include "physics/pose.hpp"
#include "camera_link.hpp"

namespace sm {
class Scanner;
class Hil {
    const Options &opts;
    Log &log;
    string arena, profile, fault, debugBoard;
    fs::path boundRoot;
    int robot = 0, publishHz = 60, gdbPort = 0, tclPort = 0;
    std::vector<Board> boards;
    Json startParams, match, props, remote, lastPose, pendingShots, scope;
    struct PendingInput {
        Json radio, latched, props, remote, match, tuning;
        bool hasProps = false, hasRemote = false, hasMatch = false, hasTuning = false, clearUi = false, paused = false;
        std::vector<Json> hits, actions;
    } pending;
    Clock::time_point nextFrozen{};
    Tuning tuning;
    std::unique_ptr<World> world;
    std::unique_ptr<PosePublisher> publisher;
    std::shared_ptr<CameraMapping> camera;
    std::shared_ptr<Scanner> scanner;
    void publishCamera(uint64_t stamp);
    std::unique_ptr<Qemu> qemu;
    std::unique_ptr<Drive> drive;
    std::unique_ptr<Referee> referee;
    std::unique_ptr<Child> proxy;
    int selected = -1;
    Strings receivers;
    Metrics metrics;
    std::vector<int> processes;
    std::mutex gate, inputGate, poseGate;
    std::condition_variable gateCv;
    std::atomic<int> gateWaiters{0};
    struct GateGuard {
        Hil &hil;
        std::unique_lock<std::mutex> lock;
        explicit GateGuard(Hil &hil);
        ~GateGuard();
    };
    std::atomic<bool> running{false}, subscribed{false};
    std::jthread thread;
    double rtf = 0, loadPct = 0;
    uint64_t tick = 0;
    size_t boardIndex(const string &id) const;
    void ensureBoards();
    void startDebug();
    void stopDebug();
    void drainInputs();
    void applyAction(const Json &p);
    Json telemetry();
    void loop(std::stop_token stop);
    void publish(uint64_t endUs, bool frozen = false);
    void stop();
public:
    Hil(const Options &opts, Log &log);
    ~Hil();
    void bind(const fs::path &assets, const string &arena, const string &profile, int robot, const Json &ecu = nullptr);
    void start(const fs::path &assets, const Json &request, const Json &snapshot);
    void shutdown();
    void toggle(const Json &p);
    void resetBoard(const Json &p);
    void program(const fs::path &assets, const Json &p, bool restart);
    void input(const string &type, const Json &p);
    void subscribe(bool on) { subscribed = on; }
    bool active() const { return running; }
    Json status();
    Json pose();
    Json boardStatus();
    Channels channels();
    std::shared_ptr<Scanner> lidar() const { return scanner; }
    void setCamera(const std::shared_ptr<CameraMapping> &next);
    std::set<int> debugPorts() const;
    bool debuggerAttached() const;
};
} // namespace sm
