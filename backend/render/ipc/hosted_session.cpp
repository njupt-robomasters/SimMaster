#include "host.hpp"
#include "session_common.hpp"

namespace render {
using namespace Diligent;

std::vector<Adapter> describeDiligent(const std::vector<platform::AdapterInfo> &devices) {
    std::vector<Adapter> list;
    for (const auto &device : devices) {
        const auto &a = device.info;
        const bool rt = a.Features.RayTracing != DEVICE_FEATURE_STATE_DISABLED &&
                        (a.RayTracing.CapFlags & RAY_TRACING_CAP_FLAG_INLINE_RAY_TRACING) != 0;
        list.push_back({device.hardwareId, a.Description, device.typeName(), a.VendorId, a.DeviceId,
                        adapterVramBytes(device) / 1048576, rt, a.Type == ADAPTER_TYPE_INTEGRATED});
    }
    return list;
}

namespace {
class DiligentRenderer final : public IHostedRenderer {
    const CliArgs &cli;
    const std::filesystem::path robots;
    const std::vector<platform::AdapterInfo> devices;
    platform::GraphicsContext g;
    Notice notify;
    std::unique_ptr<platform::SystemMonitor> monitor;
    SessionSettings settings;
    std::unique_ptr<Scene> scene;
    OffscreenTargets main, sensor;
    std::vector<ProjectileRenderState> resting;
    uint32_t restingRevision = 0;
    uint64_t vram = 0;
    bool rays = false, warmed = false, rayFailure = false;

    void updateResting(const std::vector<ProjectileRenderState> &shots) {
        if (resting.size() > shots.size()) {
            scene->resetResting();
            resting.clear();
        }
        for (unsigned i = 0; i < shots.size(); ++i) {
            const auto &shot = shots[i];
            if (i < resting.size()) {
                auto &prev = resting[i];
                if (prev.position == shot.position && prev.radius == shot.radius && prev.luminous == shot.luminous &&
                    prev.spawnClockSec == shot.spawnClockSec) continue;
                prev = shot;
            } else resting.push_back(shot);
            scene->setRestingSlot(i, shot);
        }
    }

    void submit(OffscreenTargets &targets, const Surface &surface, uint64_t stamp, const CameraState &pose,
                const PanelState &p, const PropState &props, bool industrial) {
        targets.ensure(g, surface.width, surface.height, true);
        Camera camera;
        camera.setFovDeg(pose.fov);
        camera.pose = &pose.view;
        camera.nearM = pose.nearM;
        camera.farM = pose.farM;
        camera.pos = pose.view.eye;
        const CameraProfile profile{p.preset, p.exposureMs, p.venue == 0, 0, 1.f, p.rays, p.imaging,
                                    p.plateMaterial, p.cncMaterial};
        auto rtv = targets.color->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET);
        auto dsv = targets.depth->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
        scene->draw(rtv, dsv, surface.width, surface.height, camera, 1, profile, props, industrial ? &pose.view : nullptr);
        targets.submit(g, surface.sink, stamp);
    }

  public:
    DiligentRenderer(const CliArgs &args, const std::filesystem::path &root)
        : cli(args), robots(resolveRobotRoot(root)),
          devices(platform::enumerateAdapters(cli.dx12Debug, cli.allowSoftwareAdapter)) {}

    const char *backend() const override { return platform::graphicsBackendLabel(); }
    std::vector<Adapter> adapters() const override { return describeDiligent(devices); }

    void start(size_t index, const Notice &callback) override {
        notify = callback;
        const auto &device = devices.at(index);
        platform::createGraphicsDevice(device, cli.dx12Debug, g);
        logger().setGraphicsInfo(g.device->GetAdapterInfo().Description, platform::driverVersion(g.device));
        vram = adapterVramBytes(device);
        rays = g.supportsInlineRays();
        monitor = std::make_unique<platform::SystemMonitor>(device.luid);
    }

    void configure(const SessionSettings &config) override {
        settings = config;
        settings.primary.limits = Scene::limits(g.device, kSessionColorFormat);
        auto &state = settings.primary;
        const bool unavailable = state.rt >= 2 && !rays;
        state.apply(rays);
        if (unavailable) {
            if (rayFailure) state.rt = 0;
            else notify("render.rayFallback", rayFallback("Hardware ray queries unavailable", state.rt == 1));
        }
        if (scene) {
            scene->quality(state.limits.effective(state.quality));
            scene->rays(state.rt);
        }
        if (!settings.sensorFps && sensor.color) sensor.releaseAll(g);
    }

    void load(const std::filesystem::path &arena) override {
        resting.clear();
        if (scene) {
            scene->switchArena(arena);
            scene->resetHistory();
            scene->resetResting();
            return;
        }
        auto progress = [this](const Scene::ProgressInfo &info) {
            notify("load.progress", json::Object{{"stage", info.stage}, {"progress", .08 + info.percent * .0084},
                {"current", info.current}, {"total", info.total}, {"label", info.label}, {"coldCompile", info.coldCompile}});
        };
        auto &state = settings.primary;
        scene = std::make_unique<Scene>(g.device, g.context, kSessionColorFormat, arena,
                    state.limits.effective(state.quality), robots, progress, vram, cli.cacheDir);
        scene->onRayFailure([this](const std::string &reason) {
            rays = false;
            rayFailure = true;
            settings.primary.rt = 0;
            notify("render.rayFallback", rayFallback(reason));
        });
        scene->setFullResRt(cli.rtFullRes);
        scene->rays(state.rt, progress);
        scene->setStartupProgressCallback({});
    }

    bool ensureRobot(const std::string &profile) override { return scene && scene->hasRobot(profile); }

    void draw(const FrameState &frame, const Surface &out, const Surface &aux) override {
        scene->setRenderClock(float(frame.simulationNs * 1.e-9));
        scene->setRobots(frame.robots);
        scene->setProjectiles(frame.flying);
        if (restingRevision != frame.restingRevision) {
            updateResting(frame.resting);
            restingRevision = frame.restingRevision;
        }
        const bool preview = settings.preview && frame.sensor;
        submit(main, out, frame.stamp(), preview ? *frame.sensor : frame.main, settings.primary, frame.props, preview);
        if (aux.sink && frame.sensor)
            submit(sensor, aux, frame.simulationNs, *frame.sensor, settings.sensor, frame.props, true);
        g.context->FinishFrame();
        g.device->ReleaseStaleResources();
        if (!warmed) {
            scene->flushShaderCache();
            warmed = true;
        }
    }
    platform::SystemLoad loadSample() override { return monitor->read(); }
    void poll() override {
        main.poll(g);
        sensor.poll(g);
    }
    void finish() override {
        if (scene) scene->flushShaderCache();
        main.releaseAll(g);
        sensor.releaseAll(g);
    }
};
} // namespace

int runHosted(const CliArgs &cli, const std::filesystem::path &assetsRoot) {
    DiligentRenderer renderer(cli, assetsRoot);
    return serve(cli, assetsRoot, renderer);
}
} // namespace render
