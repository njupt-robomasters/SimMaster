#include "host.hpp"
#include "camera_pacer.hpp"
#include "camera_link.hpp"
#include "precision_timer.hpp"
#include "telemetry.hpp"
#include <chrono>
#include <cstdlib>
#include <string_view>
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
uint32_t positive(const json::Value &params, const char *name) {
    const auto &v = required(params, name);
    const auto number = v.asDouble();
    if (!v.isNumber() || !(number >= 1 && number <= 0x7fffffff) || number != std::floor(number))
        throw std::invalid_argument(std::string("Expected positive render integer: ") + name);
    return uint32_t(number);
}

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
    uint32_t epoch = 0, surfaceSeq = 0;
    std::string arena;
    CameraPacer camera, viewport;
    std::shared_ptr<sm::CameraMapping> mapping;
    sm::CameraControl live{};
    uint64_t receivedNs = 0;
    bool pending = false;
    uint64_t nextTag = 0;

    void notify(const std::string &method, const json::Value &params) {
        if (!rpc.sendNotification(method, params)) throw RenderPeerClosed{};
    }
    void selectSurface(const json::Value &params) {
        auto kind = required(params, "transport").asString();
        const auto width = positive(params, "width");
        const auto height = positive(params, "height");
        const auto seq = positive(params, "surfaceSeq");
        if (seq <= surfaceSeq) throw std::invalid_argument("Stale render surface");
        if (width < 64 || width > 7680 || height < 64 || height > 4320 || width * height > 8294400)
            throw std::invalid_argument("Invalid render dimensions");
        const auto type = kind == "shm" ? FrameTransport::SharedMemory :
            kind == "ws" ? FrameTransport::WebSocket : FrameTransport::WebRtc;
        if (surface.sink) surface.sink->invalidate();
        pending = false;
        surfaceSeq = seq;
        surface = {width, height, makeTransport(rpc, type, width, height, adapters[active].id,
            field(params, "codecs").asArray(), surfaceSeq, settings.primary.targetFps)};
        surface.sink->setDelay(settings.primary.delayMs);
        auto descriptor = surface.sink->descriptor();
        descriptor["switchEpoch"] = epoch;
        descriptor["surfaceSeq"] = surfaceSeq;
        notify("surface.ready", descriptor);
    }
    void configure(const json::Value &params) {
        const auto caps = driver.capabilities();
        settings.apply(params, caps);
        const auto &p = settings.primary;
        if (p.rt != p.requestedRt) {
            const char *reason = !p.quality.pbr ? "Ray tracing requires PBR" :
                p.requestedRt == 1 ? "Simulated ray tracing unavailable" : "Hardware ray queries unavailable";
            notify("render.rayFallback", rayFallback(reason, p.rt == 1, caps.hardwareRt));
        }
        viewport.configure(p.targetFps);
        updateCamera(true);
        if (surface.sink) surface.sink->setDelay(settings.primary.delayMs);
    }
    void updateCamera(bool changed) {
        // The USB endpoint owns the capture switch, including while the tab is hidden.
        const auto next = mapping ? mapping->get<sm::CameraLink>()->control.read() : sm::CameraControl{};
        if (!changed && !std::memcmp(&next,&live,sizeof(live))) return;
        live = next;
        settings.sensorFps = int(live.fps);
        if (live.fps) {
            if (live.width<64 || live.width>1440 || live.height<64 || live.height>1080 || live.fps>240)
                throw std::runtime_error("Invalid camera mapping");
            settings.sensor.exposureMs = live.exposureUs*.001f;
            settings.sensor.imaging.gainDb = live.gainDb;
            settings.sensor.imaging.automatic = false;
        }
        if (sensor.sink && (!live.fps || live.width != sensor.width || live.height != sensor.height)) {
            sensor.sink->invalidate();
            sensor = {};
        }
        if (live.fps && !sensor.sink)
            sensor = {live.width,live.height,makeSensorTransport(mapping,live.width,live.height)};
        camera.configure(settings.sensorFps);
        driver.configure(settings);
    }
    bool exposure(Clock::time_point now) {
        if (!sensor.sink || !frame.epoch) return false;
        auto pose = mapping->get<sm::CameraLink>()->pose.read();
        if (!pose.sampleNs) {
            if (!frame.sensor || !camera.consume(now,receivedNs)) return false;
            frame.sensorSampleNs = receivedNs | sm::noPhysicalSample;
            return true;
        }
        if (!camera.consume(now,pose.sampleNs)) return false;
        frame.sensorSampleNs = pose.sampleNs;
        if (!frame.sensor) frame.sensor = CameraState{{},56.f,.04f,140.f};
        auto &v = frame.sensor->view;
        auto yUp = [](const std::array<float,3> &xyz){ return std::array<float,3>{xyz[0],xyz[2],-xyz[1]}; };
        v.eye = yUp(pose.eye);
        v.forward = yUp(pose.forward);
        v.up = yUp(pose.up);
        for (int i=0; i<3; ++i) {
            const int a = (i+1)%3, b = (i+2)%3;
            v.right[i] = v.forward[a]*v.up[b]-v.forward[b]*v.up[a];
        }
        v.owner = (pose.robot<100 ? "r" : "b") + std::to_string(pose.robot);
        return true;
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
        if (epoch || positive(params, "protocolVersion") != 2) throw std::invalid_argument("Expected session.init v2");
        epoch = positive(params, "switchEpoch");
        nextTag = (uint64_t(epoch) << 32) | positive(params, "cameraSeq");
        const auto id = field(params, "adapterId").asString();
        if (adapters.empty()) throw std::runtime_error("No hardware graphics adapter available");
        auto selected = std::find_if(adapters.begin(), adapters.end(), [&](const auto &a) { return a.id == id; });
        const bool unavailable = selected == adapters.end() && !id.empty() && id != "auto";
        if (selected == adapters.end())
            selected = std::find_if(adapters.begin(), adapters.end(), [](const auto &a) { return a.type == "discrete"; });
        if (selected != adapters.end()) active = selected - adapters.begin();
        driver.start(active, [this](const auto &method, const auto &data) { notify(method, data); });
        const auto caps = driver.capabilities();
        adapters[active].hardwareRt = caps.hardwareRt;
        notify("session.ready", json::Object{{"protocolVersion", 2}, {"backend", driver.backend()},
            {"supportsPlanarReflections", caps.planarReflections}, {"supportsSimulatedRayTracing", caps.simulatedRays},
            {"activeAdapterIndex", unsigned(active)}, {"adapterDetails", describe(adapters)}, {"adapterFallback", unavailable}});
        configure(required(params, "settings"));
        selectSurface(params);
        load(params);
    }

  public:
    Session(RpcChannel &channel, const std::filesystem::path &path, IHostedRenderer &d)
        : rpc(channel), root(path), driver(d), adapters(d.adapters()), decoder(root) {
        if (const auto *name = std::getenv("SIMMASTER_CAMERA_SHM")) mapping = std::make_shared<sm::CameraMapping>(name,false);
    }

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
                receivedNs = std::chrono::duration_cast<std::chrono::nanoseconds>(Clock::now().time_since_epoch()).count();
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
        FrameTelemetry stats;
        bool submitted = false;
        while (!watcher.eofReached()) {
            if (!submitted && (sensor.sink || pending))
                sm::waitUntil(Clock::now()+std::chrono::microseconds(450));
            if (!receive(submitted || sensor.sink || pending ? 0 : 2)) break;
            driver.poll();
            if (surface.sink) surface.sink->poll();
            if (epoch) updateCamera(false);
            const auto now = Clock::now();
            const bool capture = exposure(now);
            // During capture keep at most one display readback in flight. Coalesce
            // updates before drawing so the next exposure can use a fresh pose.
            const bool present = pending && (!sensor.sink || !driver.viewportInFlight()) &&
                                 (!settings.primary.targetFps || viewport.consume(now,frame.cameraSeq));
            submitted = present || capture;
            if (!submitted) continue;
            driver.draw(frame, present ? surface : Surface{}, capture ? sensor : Surface{});
            if (present) {
                pending = false;
                stats.finish(now, driver, rpc);
            }
        }
    }

    void finish() {
        // A stopped consumer cannot acknowledge delayed or pending frames.
        if (surface.sink) surface.sink->invalidate();
        if (sensor.sink) sensor.sink->invalidate();
        driver.finish();
    }
};
} // namespace

int serve(const CliArgs &cli, const std::filesystem::path &assetsRoot, IHostedRenderer &driver) {
    const auto *secret = std::getenv("SIMMASTER_RENDER_NONCE");
    const std::string_view nonce = secret ? secret : "";
    if (nonce.size() != 64 || nonce.find_first_not_of("0123456789abcdefABCDEF") != std::string_view::npos)
        throw std::invalid_argument("Hosted render requires a valid process nonce");
    RpcChannel rpc;
    if (!rpc.connect(cli.hostPort, secret)) return 1;
    platform::StdinEofWatcher watcher;
    watcher.start();
    Session session(rpc, assetsRoot, driver);
    try {
        try { session.run(watcher); }
        catch (const RenderPeerClosed &) {
            logMsg(LogLevel::Info, "Host closed the render channel");
        }
        session.finish();
        return 0;
    } catch (const std::exception &error) {
        rpc.sendNotification("session.error", json::Object{{"message", error.what()}});
        throw;
    }
}
} // namespace render
