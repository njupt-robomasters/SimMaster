#pragma once
#include "core/socket.hpp"
#include "core/process.hpp"
#include "core/log.hpp"
#include "camera_link.hpp"

namespace sm {
class RenderTunnel {
    const string ticket = randomToken();
    const Clock::time_point expires = Clock::now() + 20s;
    Log &log;
    std::unique_ptr<Child> child;
    Socket socket{io()};
    std::atomic<bool> ended{false};
    std::atomic<bool> sendingFrames{false};
    std::thread reader;
public:
    const int width, height;
    const std::shared_ptr<CameraMapping> camera = std::make_shared<CameraMapping>("simmaster-camera-"+randomToken(16),true);
    bool claimed = false;
    RenderTunnel(const Options &opts, Log &log, const fs::path &assets, int width, int height);
    ~RenderTunnel();
    bool active() const { return !ended && (claimed || Clock::now() < expires); }
    bool ready() const { return sendingFrames && !ended; }
    const string &credential() const { return ticket; }
    void start(std::function<bool(int, string_view)> sendFrame);
    void push(int opcode, string_view payload);
    void stop();
};

class Renderer {
    const Options &opts;
    Log &log;
    std::mutex lock;
    std::vector<std::shared_ptr<RenderTunnel>> sessions;
    Json adapters = Json::array();
    std::atomic<bool> discovered{false};
    std::thread probe;
    Json describe() const;
public:
    Renderer(const Options &opts, Log &log) : opts(opts), log(log) {}
    ~Renderer();
    bool available() const { return fs::is_regular_file(opts.render); }
    void discover();
    bool poll();
    Json status();
    std::shared_ptr<CameraMapping> activeCamera();
    Json configure(const fs::path &assets, const Json &p);
    std::shared_ptr<RenderTunnel> claim(string_view credential);
    void stop();
};
} // namespace sm
