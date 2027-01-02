#include "render.hpp"

namespace sm {
namespace {
const Strings headless{"--headless", "--mute-audio", "--no-activate"};
}
RenderTunnel::RenderTunnel(const Options &opts, Log &log, const fs::path &assets, int w, int h)
    : log(log), width(w), height(h) {
    require(w >= 64 && w <= 7680 && h >= 64 && h <= 4320 && w*h <= 8294400, "Invalid render dimensions");
    require(!assets.empty() && fs::is_directory(assets / "arenas"), "场地资源未就绪");
    Listener listener(io());
    listen(listener);
    auto args = headless;
    args.insert(args.end(), {"--assets-dir", utf8(assets), "--log-dir", utf8(opts.logs), "--config-dir", utf8(opts.data),
        "--cache-dir", utf8(opts.cache), "--host-port", to_string(listener.local_endpoint().port())});
    const auto nonce = randomToken();
    Child::Env env{{"SIMMASTER_RENDER_NONCE", nonce},{"SIMMASTER_CAMERA_SHM",camera->name}};
    child = std::make_unique<Child>(opts.render, args, env, [&log](const string &line) { log.write("RENDER", line); });
    auto deadline = Clock::now() + 12s;
    while (Clock::now() < deadline && child->running()) {
        socket = acceptUntil(listener, deadline, [&] { return child->running(); });
        timeouts(socket, 1200);
        string handshake(nonce.size(), '\0');
        asio::error_code ec;
        asio::read(socket, asio::buffer(handshake), ec);
        if (!ec && equalSecret(handshake, nonce)) {
            timeouts(socket, 0);
            return;
        }
        socket.close();
    }
    throw std::runtime_error("Render startup failed: " + child->tail());
}
RenderTunnel::~RenderTunnel() {
    stop();
    // Terminate the child BEFORE joining reader so a hung GPU/shader process cannot
    // keep the peer socket open and deadlock ~RenderTunnel().
    if (child) child->terminate();
    if (reader.joinable()) reader.join();
    child.reset();
}
void RenderTunnel::stop() {
    if (ended.exchange(true)) return;
    interrupt(socket);
    if (child) child->closeInput();
}
void RenderTunnel::push(int opcode, string_view payload) {
    require(!payload.empty() && payload.size() <= (1 << 20) && !ended, "Invalid render packet");
    uint32_t length = uint32_t(payload.size()) | (opcode == 2 ? 0x80000000u : 0u);
    std::array<asio::const_buffer, 2> buffers{asio::buffer(&length, 4), asio::buffer(payload)};
    std::lock_guard wlock(writeMutex);
    if (ended) throw std::runtime_error("Render tunnel closed");
    asio::write(socket, buffers);
}
void RenderTunnel::start(std::function<bool(int, string_view)> sendFrame) {
    reader = std::thread([this, sendFrame = std::move(sendFrame)] {
        try {
            std::vector<char> packet;
            for (;;) {
                uint32_t word;
                receive(socket, &word, 4);
                size_t size = word & 0x7fffffffu;
                require(size && size <= 3840*2160*4 + 32, "Invalid display frame size");
                if (size > packet.size()) packet.resize(size);
                receive(socket, packet.data(), size);
                if (word >> 31 || (size < 1024 && string_view(packet.data(),size).find("surface.ready") != string_view::npos))
                    sendingFrames = true;
                if (!ended && !sendFrame(word >> 31 ? 2 : 1, {packet.data(), size})) stop();
            }
        } catch (const std::exception &error) {
            if (!ended) log.write("RENDER", error.what(), true);
        }
        stop();
        sendFrame(8, {});
    });
}
Renderer::~Renderer() {
    stop();
    if (probe.joinable()) probe.join();
}
void Renderer::discover() {
    if (!available() || probe.joinable()) return;
    probe = std::thread([this] {
        try {
            auto args = headless;
            args.emplace_back("--list-adapters");
            auto lines = split(run(opts.render, args, 15s), '\n');
            for (auto it = lines.rbegin(); it != lines.rend(); ++it) {
                if (!it->starts_with('[')) continue;
                auto parsed = Json::parse(*it, nullptr, false);
                if (!parsed.is_array()) continue;
                std::lock_guard guard(lock);
                adapters = std::move(parsed);
                discovered = true;
                return;
            }
            throw std::runtime_error("Invalid graphics adapter list");
        } catch (const std::exception &e) { log.write("RENDER", e.what(), true); }
    });
}
Json Renderer::describe() const {
    auto current = std::find_if(sessions.rbegin(), sessions.rend(), [](auto &t) { return t->active(); });
    bool running = current != sessions.rend();
    return {{"available", available()}, {"running", running}, {"width", running ? (*current)->width : 0},
            {"height", running ? (*current)->height : 0}, {"adapterDetails", adapters}};
}
Json Renderer::status() { std::lock_guard guard(lock); return describe(); }
std::shared_ptr<CameraMapping> Renderer::activeCamera() {
    std::lock_guard guard(lock);
    // During a hot handoff keep the active camera until the outgoing viewport
    // closes. A candidate can still be compiling the arena's shaders.
    for (auto &session : sessions) if (session->ready()) return session->camera;
    return {};
}
bool Renderer::poll() {
    std::lock_guard guard(lock);
    auto removed = std::erase_if(sessions, [](auto &t) { return !t->active(); });
    return discovered.exchange(false) || dirty.exchange(false) || removed != 0;
}
Json Renderer::configure(std::unique_lock<std::mutex> &sessionLock, const std::shared_ptr<std::atomic<bool>> &auth,
                         const fs::path &assets, const Json &p) {
    if (!field(p, "enabled", false)) {
        stop();
        clearDirty();
        return status();
    }
    const int w = p.at("width"), h = p.at("height");
    {
        std::lock_guard guard(lock);
        std::erase_if(sessions, [](auto &t) { return !t->claimed || !t->active(); });
        require(sessions.size() + starting < 2, "正在切换渲染器");
        ++starting;
    }
    // Spawn and handshake the render child outside both Session::gate and Renderer::lock
    // so 12s cold startup never freezes HIL telemetry or other clients.
    sessionLock.unlock();
    std::shared_ptr<RenderTunnel> tunnel;
    std::exception_ptr failure;
    try {
        tunnel = std::make_shared<RenderTunnel>(opts, log, assets, w, h);
    } catch (...) {
        failure = std::current_exception();
    }
    sessionLock.lock();
    if (failure) {
        {
            std::lock_guard guard(lock);
            --starting;
        }
        std::rethrow_exception(failure);
    }
    if (auth && !auth->load(std::memory_order_acquire)) {
        {
            std::lock_guard guard(lock);
            --starting;
        }
        tunnel->stop();
        return describe();
    }
    std::lock_guard guard(lock);
    --starting;
    sessions.push_back(tunnel);
    auto reply = describe();
    reply["ticket"] = tunnel->credential();
    return reply;
}
std::shared_ptr<RenderTunnel> Renderer::claim(string_view ticket) {
    std::lock_guard guard(lock);
    for (auto &t : sessions) {
        if (t->active() && !t->claimed && equalSecret(ticket, t->credential())) {
            t->claimed = true;
            return t;
        }
    }
    return {};
}
bool Renderer::stop() {
    std::vector<std::shared_ptr<RenderTunnel>> old;
    {
        std::lock_guard guard(lock);
        old.swap(sessions);
    }
    for (auto &t : old) t->stop();
    if (!old.empty()) dirty.store(true, std::memory_order_relaxed);
    return !old.empty();
}
} // namespace sm
