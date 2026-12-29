#include "host.hpp"
#include "camera_pacer.hpp"
#include "telemetry.hpp"
#include <chrono>
#include <iostream>
#include <stdexcept>

namespace render {
using Clock = std::chrono::steady_clock;

json::Value Adapter::detail(unsigned index) const {
    return json::Object{{"id", id}, {"index", index}, {"name", name}, {"type", type},
                        {"vendorId", vendorId}, {"deviceId", deviceId}, {"vramMb", vramMb},
                        {"hwRtCapable", hardwareRt}, {"unifiedMemory", unifiedMemory}};
}

json::Array describe(const std::vector<Adapter> &adapters) {
    json::Array result;
    for (unsigned i = 0; i < adapters.size(); ++i) result.push_back(adapters[i].detail(i));
    return result;
}

namespace {
class Session {
    RpcChannel &rpc;
    const std::filesystem::path &root;
    IHostedRenderer &driver;
    std::vector<Adapter> adapters;
    size_t active = 0;
    SessionSettings settings;
    Surface surface, sensor;
    FrameDecoder decoder;
    FrameState frame;
    uint32_t epoch = 0;
    std::string arena;
    CameraPacer camera;
    bool pending = false, unavailableReported = false;
    uint64_t nextTag = 0;

    void notify(const std::string &method, const json::Value &params) {
        if (!rpc.sendNotification(method, params)) throw std::runtime_error("Render control disconnected");
    }
    void selectSurface(const json::Value &params) {
        auto kind = required(params, "transport").asString();
        const auto width = required(params, "width").asInt();
        const auto height = required(params, "height").asInt();
        if (width < 64 || width > 7680 || height < 64 || height > 4320 || width * height > 8294400)
            throw std::invalid_argument("Invalid render dimensions");
        const auto type = kind == "shm" ? FrameTransport::SharedMemory :
            kind == "ws" ? FrameTransport::WebSocket : FrameTransport::WebRtc;
        if (surface.sink) surface.sink->invalidate();
        surface = {unsigned(width), unsigned(height), makeTransport(rpc, type, width, height)};
        surface.sink->setDelay(settings.primary.delayMs);
        auto descriptor = surface.sink->descriptor();
        descriptor["switchEpoch"] = epoch;
        descriptor["surfaceSeq"] = field(params, "surfaceSeq").asInt();
        notify("surface.ready", descriptor);
    }
    void configure(const json::Value &params) {
        const bool capable = adapters[active].hardwareRt;
        settings.apply(params, capable);
        if (!capable && settings.primary.requestedRt >= 2 && !unavailableReported) {
            unavailableReported = true;
            notify("render.rayFallback", json::Object{{"reason", "Hardware ray queries unavailable"},
                                                      {"hwRtCapable", false}, {"rayTracing", "simulated"}});
        }
        driver.configure(settings);
        if (surface.sink) surface.sink->setDelay(settings.primary.delayMs);
        if (sensor.sink && (!settings.sensorFps || settings.sensorWidth != sensor.width || settings.sensorHeight != sensor.height))
            sensor.sink->invalidate();
        if (!settings.sensorFps) sensor = {};
        else if (settings.sensorWidth != sensor.width || settings.sensorHeight != sensor.height) {
            sensor = {settings.sensorWidth, settings.sensorHeight,
                      makeSensorTransport(rpc, settings.sensorWidth, settings.sensorHeight)};
        }
        camera.configure(settings.sensorFps);
    }
    void load(const json::Value &params) {
        auto id = required(params, "arenaId").asString();
        if (!validAssetId(id)) throw std::invalid_argument("Invalid arena ID");
        const auto file = root / "arenas" / id / "field.glb";
        if (!std::filesystem::is_regular_file(file)) throw std::invalid_argument("Arena asset not found");
        surface.sink->invalidate();
        if (sensor.sink) sensor.sink->invalidate();
        pending = false;
        const auto previous = frame.cameraSeq;
        frame = {};
        frame.cameraSeq = previous;
        if (id != arena) {
            notify("load.progress", json::Object{{"stage", "arenas"}, {"progress", .08}});
            driver.load(file);
            arena = id;
        }
        notify("load.progress", json::Object{{"stage", "first_frame"}, {"progress", .94}});
    }
    void init(const json::Value &params) {
        if (epoch || required(params, "protocolVersion").asInt() != 2) throw std::invalid_argument("Expected session.init v2");
        const auto requestedEpoch = required(params, "switchEpoch").asInt();
        const auto seq = required(params, "cameraSeq").asInt();
        if (requestedEpoch <= 0 || seq <= 0) throw std::invalid_argument("Invalid initial camera stamp");
        epoch = requestedEpoch;
        nextTag = (uint64_t(epoch) << 32) | uint32_t(seq);
        const auto id = field(params, "adapterId").asString();
        if (adapters.empty()) throw std::runtime_error("No hardware graphics adapter available");
        auto selected = std::find_if(adapters.begin(), adapters.end(), [&](const auto &a) { return a.id == id; });
        const bool unavailable = selected == adapters.end() && !id.empty() && id != "auto";
        if (selected == adapters.end())
            selected = std::find_if(adapters.begin(), adapters.end(), [](const auto &a) { return a.type == "discrete"; });
        if (selected != adapters.end()) active = selected - adapters.begin();
        driver.start(active, [this](const auto &method, const auto &data) { notify(method, data); });
        notify("session.ready", json::Object{{"protocolVersion", 2}, {"backend", driver.backend()},
            {"activeAdapterIndex", unsigned(active)}, {"adapterDetails", describe(adapters)}, {"adapterFallback", unavailable}});
        configure(required(params, "settings"));
        selectSurface(params);
        load(params);
    }

  public:
    Session(RpcChannel &channel, const std::filesystem::path &path, IHostedRenderer &d)
        : rpc(channel), root(path), driver(d), adapters(d.adapters()), decoder(root) {}

    bool receive(int timeout) {
        json::Value msg;
        std::string bytes;
        for (unsigned i = 0; i < 32; ++i) {
            const int status = rpc.tryReceive(msg, bytes, i ? 0 : timeout);
            if (status < 0) return false;
            if (!status) break;
            if (status == 2) {
                const bool first = nextTag != 0;
                decoder.decode(bytes, epoch, frame);
                if (nextTag && frame.stamp() != nextTag) throw std::runtime_error("Initial camera stamp mismatch");
                nextTag = 0;
                if (frame.sensor) camera.pose(Clock::now());
                pending = true;
                if (first) break; // Submit the promised initial camera even during bursts.
                continue;
            }
            const auto &method = required(msg, "method").asString();
            const auto &params = field(msg, "params");
            const auto *id = msg.find("id");
            json::Value result = json::Object{{"ok", true}};
            if (method == "session.shutdown") return false;
            if (method == "session.init") init(params);
            else if (method == "adapters.list") result = describe(adapters);
            else if (!epoch) throw std::invalid_argument("Initialize session first");
            else if (method == "arena.load") load(params);
            else if (method == "settings.apply") configure(params);
            else if (method == "transport.select") selectSurface(params);
            else if (method == "robot.load") {
                const auto profile = required(params, "profileId").asString();
                if (!validAssetId(profile) || !driver.ensureRobot(profile))
                    result = json::Object{{"ok", false}};
            }
            else {
                if (id) rpc.sendError(*id, -32601, "Unknown render method");
                continue;
            }
            if (id) rpc.sendResult(*id, std::move(result));
        }
        return true;
    }

    void run(platform::StdinEofWatcher &watcher) {
        platform::FramePacer pacer;
        FrameTelemetry stats;
        while (!watcher.eofReached() && receive(pending ? 0 : 2)) {
            const auto now = Clock::now();
            driver.poll();
            if (surface.sink) surface.sink->poll();
            if (!pending) continue;
            const bool aux = frame.sensor && sensor.sink && camera.consume(now, settings.primary.rt >= 2);
            driver.draw(frame, surface, aux ? sensor : Surface{});
            pending = false;
            stats.finish(now, driver, rpc);
            pacer.wait(now, settings.primary.effectiveHostedFps());
        }
        driver.finish();
    }
};
} // namespace

int serve(const CliArgs &cli, const std::filesystem::path &assetsRoot, IHostedRenderer &driver) {
    platform::StdinEofWatcher watcher;
    watcher.start();
    RpcChannel rpc;
    const auto *secret = std::getenv("SIMMASTER_RENDER_NONCE");
    if (!rpc.connect(cli.hostPort, secret ? secret : cli.sessionToken)) return 1;
    Session session(rpc, assetsRoot, driver);
    try {
        session.run(watcher);
        return 0;
    } catch (const std::exception &error) {
        rpc.sendNotification("session.error", json::Object{{"message", error.what()}});
        throw;
    }
}
} // namespace render
