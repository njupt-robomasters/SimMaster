#pragma once
#include "core/assets.hpp"
#include "render.hpp"

namespace sm {
struct Peer {
    using Writer = std::function<bool(int, string_view)>;
    string id, kind, label;
    const string grant = randomToken();
    const string address;
    const bool local, bearer;
    bool subscribed = false, revoked = false;
    Writer write;
    Peer(string address, bool local, bool bearer, Writer write)
        : address(std::move(address)), local(local), bearer(bearer), write(std::move(write)) {}
    void send(string_view type, const Json &payload, const Json &request = {}) const;
    void sendSerialized(string_view text) const { write(1, text); }
};
class Hil;
class Sensors;
class Session {
    const Options &opts;
    Log &log;
public:
    // Declared BEFORE renderer/hil/sensors so C++ reverse destruction stops all
    // child processes and releases file handles before Assets deletes asset-views/.
    Assets assets;
private:
    std::mutex gate;
    std::vector<Peer *> clients;
    Peer *owner = nullptr;
    std::shared_ptr<std::atomic<bool>> authorization;
    uint64_t epoch = 0;
    Clock::time_point detached = Clock::now();
    Clock::time_point nextTelemetry{};
    Clock::time_point nextIdleCheck{};
    bool debugActive = false;
    fs::path publishedRoot;
    string arena = "rmuc2027_7v7", profile;
    int robot = 3;
    Json match;
    Renderer renderer;
    std::unique_ptr<Hil> hil;
    std::unique_ptr<Sensors> sensors;
    std::shared_ptr<CameraMapping> camera;
    bool wasRunning = false;
    Json lease(const Peer &client) const;
    void rejectControl(Peer &peer, string_view type, const Json &id = {}) const;
    Json snapshot();
    void resetMatch();
    void refreshAssets();
    void bindSensors();
    void changeOwner(Peer *peer);
    void hello(Peer &peer, const Json &p, const Json &id, string_view secret);
    void dispatch(std::unique_lock<std::mutex> &lock, Peer &peer, const string &type, const Json &p, const Json &id);
    void broadcast(string_view type, const Json &data, Peer *except = nullptr);
    void broadcastFiltered(string_view type, const Json &data, const std::function<bool(const Peer &)> &predicate);
    void notifyLease();
    void subscribe();
    void dispatchHil(Peer &peer, const string &type, const Json &p, const Json &id);
public:
    Session(const Options &opts, Log &log);
    ~Session();
    void receive(Peer &peer, int opcode, string_view payload, string_view secret);
    void disconnect(Peer &peer);
    std::shared_ptr<RenderTunnel> claim(string_view ticket, bool local, string_view address);
    Json clearCache(string_view grant);
    void assetsCommitted();
    Assets::Authorize controller(string_view grant, bool local);
    std::set<string> paired();
    std::optional<string> remoteController();
    void revokeRemote();
    std::set<int> ports();
    size_t count();
    bool tick();
};
} // namespace sm
