#include "json.hpp"
#include "logger.hpp"
#include "options.hpp"
#include "overlay.hpp"
#include "platform/platform.hpp"
#include "png_writer.hpp"
#include "props.hpp"
#include "scene.hpp"
#include "session_common.hpp"

#include <algorithm>
#include <charconv>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

using namespace Diligent;
using namespace render;
namespace fs = std::filesystem;

namespace {

int parsePositiveInt(const std::string &s, int minVal, int maxVal) {
    int v = 0;
    const auto r = std::from_chars(s.data(), s.data() + s.size(), v);
    if (r.ec != std::errc{} || r.ptr != s.data() + s.size() || v < minVal || v > maxVal)
        throw std::runtime_error("Invalid integer argument: " + s);
    return v;
}

CliArgs parseArgs(const std::vector<std::string> &argv) {
    const int argc = static_cast<int>(argv.size());
    CliArgs o;
    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        std::string inlineVal;
        if (auto eq = arg.find('='); eq != std::string::npos) {
            inlineVal = arg.substr(eq + 1);
            arg = arg.substr(0, eq);
        }
        auto nextVal = [&]() -> std::string {
            if (!inlineVal.empty()) return inlineVal;
            if (i + 1 >= argc) throw std::runtime_error("Missing value for " + arg);
            return argv[++i];
        };

        if (arg == "--help" || arg == "-h") {
            std::cout << "render [--host-port PORT] [--session-token TOK] [--headless] [--list-adapters]\n"
                      << "          [--adapter auto|discrete|integrated|software|INDEX] [--allow-software-adapter] [--size WxH] [--config-dir DIR]\n"
                      << "          [--log-dir DIR] [--assets-dir DIR] [--log-level debug|info|warn|error] [--log-max-mb MB]\n"
                      << "          [--asset PATH] [--arena ID] [--capture PATH.png] [--show-ui|--no-ui] [--detail-panel 1..3]\n"
                      << "          [--props-panel 0..4] [--rt off|simulated|balanced|full] [--tier low|medium|high]\n"
                      << "          [--rt-ao 0..4] [--camera 1..11] [--view 1..7] [--venue stadium|none]\n"
                      << "          [--prop-events SPEC] [--no-activate] [--dx12-debug]\n";
            std::exit(0);
        }
        // Standalone renderer has no audio output or LAN discovery. Accept the shared test flags.
        if (arg == "--loopback-only" || arg == "--mute") continue;
        if (arg == "--allow-software-adapter") { o.allowSoftwareAdapter = true; continue; }
        if (arg == "--list-adapters") { o.listAdapters = true; continue; }
        if (arg == "--headless") { o.headless = true; continue; }
        if (arg == "--show-ui") { o.showUi = true; continue; }
        if (arg == "--no-ui") { o.noUi = true; continue; }
        if (arg == "--no-activate") { o.noActivate = true; continue; }
        if (arg == "--dx12-debug") { o.dx12Debug = true; continue; }
        if (arg == "--rt-fullres") { o.rtFullRes = true; continue; }

        if (arg == "--host-port") { o.hostPort = static_cast<uint16_t>(parsePositiveInt(nextVal(), 0, 65535)); }
        else if (arg == "--session-token") { o.sessionToken = nextVal(); }
        else if (arg == "--adapter") { o.adapter = nextVal(); }
        else if (arg == "--config-dir") { o.configDir = pathFromUtf8(nextVal()); }
        else if (arg == "--log-dir") { o.logDir = pathFromUtf8(nextVal()); }
        else if (arg == "--cache-dir") { o.cacheDir = pathFromUtf8(nextVal()); }
        else if (arg == "--assets-dir") { o.assetsDir = fs::absolute(pathFromUtf8(nextVal())); }
        else if (arg == "--log-level") {
            if (!parseLogLevel(nextVal(), o.logLevel)) throw std::runtime_error("Invalid --log-level");
            o.hasLogLevel = true;
        } else if (arg == "--log-max-mb") { o.logMaxMb = parsePositiveInt(nextVal(), 0, 65536); }
        else if (arg == "--log-retention-days") { o.logRetentionDays = parsePositiveInt(nextVal(), 0, 3650); }
        else if (arg == "--asset") { o.assetPath = fs::absolute(pathFromUtf8(nextVal())); }
        else if (arg == "--arena") { o.arenaId = nextVal(); }
        else if (arg == "--capture") { o.capturePath = fs::absolute(pathFromUtf8(nextVal())); }
        else if (arg == "--size") {
            const auto val = nextVal();
            const auto x = val.find('x');
            if (x == std::string::npos) throw std::runtime_error("Expected WxH for --size");
            o.width = static_cast<unsigned>(parsePositiveInt(val.substr(0, x), 64, 8192));
            o.height = static_cast<unsigned>(parsePositiveInt(val.substr(x + 1), 64, 8192));
            o.sizeSpecified = true;
        } else if (arg == "--tier") {
            const auto v = nextVal();
            if (v == "low" || v == "basic") o.tier = 1;
            else if (v == "medium") o.tier = 2;
            else if (v == "high") o.tier = 3;
            else throw std::runtime_error("Invalid --tier: " + v);
            o.tierSpecified = true;
        } else if (arg == "--rt") {
            const auto v = nextVal();
            if (v == "off") o.rt = 0;
            else if (v == "simulated") o.rt = 1;
            else if (v == "balanced") o.rt = 2;
            else if (v == "full") o.rt = 3;
            else throw std::runtime_error("Invalid --rt: " + v);
        } else if (arg == "--rt-ao") { o.rtAoSamples = parsePositiveInt(nextVal(), 0, 4); }
        else if (arg == "--msaa") { o.msaaOverride = nextVal(); }
        else if (arg == "--camera") { o.camera = parsePositiveInt(nextVal(), 1, 11); }
        else if (arg == "--view") { o.view = parsePositiveInt(nextVal(), 1, 7); }
        else if (arg == "--venue") { o.venue = (nextVal() == "none") ? 1 : 0; }
        else if (arg == "--detail-panel") { o.detailPanel = parsePositiveInt(nextVal(), 1, 3); }
        else if (arg == "--hint") { o.hintPreview = parsePositiveInt(nextVal(), 0, 3); }
        else if (arg == "--props-panel") { o.propsPanel = parsePositiveInt(nextVal(), 0, 4); }
        else if (arg == "--prop-events") { o.propEvents = nextVal(); }
        else if (arg == "--advance") { o.advanceSec = std::stof(nextVal()); }
        else throw std::runtime_error("Unknown option: " + arg);
    }
    return o;
}

bool isMain7v7Arena(const std::string &id) {
    return id == "rmuc2027_7v7" || id == "rmuc2027";
}

int runStandaloneHeadless(const CliArgs &cli, const fs::path &assetsRoot,
                          const RenderOptionsSchema &schema, const ReadOnlyHostSettings &hostCfg) {
    auto adapters = platform::enumerateAdapters(cli.dx12Debug, cli.allowSoftwareAdapter);
    auto activeAdapter = selectAdapter(adapters, cli.adapter);
    platform::GraphicsContext g;
    platform::createGraphicsDevice(activeAdapter, cli.dx12Debug, g);
    logger().setGraphicsInfo(g.device->GetAdapterInfo().Description, platform::driverVersion(g.device));

    bool hwRtSupported = g.supportsInlineRays();

    PanelState state;
    state.limits = Scene::limits(g.device, kSessionColorFormat);
    if (hostCfg.hasRenderSettings) state.applyJson(hostCfg.renderSettings, hwRtSupported);
    if (cli.tierSpecified || !hostCfg.hasRenderSettings) {
        state.tier = cli.tier;
        state.quality = Quality::preset(cli.tier);
    }
    if (!cli.msaaOverride.empty()) {
        json::Object patch;
        patch["msaa"] = cli.msaaOverride;
        state.applyJson(json::Value(std::move(patch)), hwRtSupported);
    }
    state.requestedRt = cli.rt >= 0 ? cli.rt : (hwRtSupported ? 2 : 1);
    state.rays = RaySettings::preset(state.requestedRt);
    if (cli.rtAoSamples >= 0) {
        state.rays.ao = cli.rtAoSamples;
        state.rayCustom = true;
    }
    state.venue = cli.venue;
    state.view = cli.view;
    state.camera = cli.camera;
    state.details = (cli.detailPanel == 1);
    state.rayDetails = (cli.detailPanel == 2);
    state.imageDetails = (cli.detailPanel == 3);
    state.hint = cli.hintPreview;
    state.apply(hwRtSupported);

    const fs::path arenaFile = resolveArenaAssetPath(assetsRoot, cli.arenaId, cli.assetPath);
    const std::string activeArenaId = arenaFile.parent_path().filename().u8string();
    const fs::path robotRoot = resolveRobotRoot(assetsRoot);
    for (size_t i = 0; i < schema.arenas.size(); ++i)
        if (schema.arenas[i].value == activeArenaId) state.arena = static_cast<int>(i);
    auto scene = std::make_unique<Scene>(g.device, g.context, kSessionColorFormat, arenaFile,
                                         state.limits.effective(state.quality), robotRoot,
                                         Scene::ProgressFn{}, adapterVramBytes(activeAdapter), cli.cacheDir);
    scene->setFullResRt(cli.rtFullRes);
    scene->onRayFailure([&](const std::string &) { hwRtSupported = false; state.apply(false); });
    scene->rays(state.rt);

    const auto [w, h] = renderSize(cli.width, cli.height);
    OffscreenTargets targets;
    targets.ensure(g, w, h, false);

    Camera camera;
    if (cli.camera != 1 || isMain7v7Arena(activeArenaId)) camera.preset(state.camera);
    else applyArenaOverviewCamera(camera, activeArenaId, state.fovDeg);
    PropState props;
    if (cli.propsPanel >= 0) {
        props.panel = true;
        props.tab = cli.propsPanel;
    }
    if (!cli.propEvents.empty()) props.configure(cli.propEvents);
    if (cli.advanceSec > 0.f) {
        const int steps = std::max(1, int(std::ceil(cli.advanceSec / 0.016f)));
        const float stepDt = cli.advanceSec / float(steps);
        for (int s = 0; s < steps; ++s) props.advance(stepDt);
    }

    std::unique_ptr<Overlay> panel;
    if (cli.showUi && !cli.noUi) panel = std::make_unique<Overlay>(g.device, kSessionColorFormat, schema);

    std::vector<std::string> devices;
    for (const auto &a : adapters) devices.emplace_back(a.info.Description);
    const std::string gpuName(g.device->GetAdapterInfo().Description);

    const int totalFrames = cli.showUi ? 6 : 4;
    for (int f = 0; f < totalFrames; ++f) {
        CameraProfile prof{state.preset, state.exposureMs, state.venue == 0, 0, 1.f, state.rays, state.imaging, state.plateMaterial, state.cncMaterial};
        auto rtv = targets.color->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET);
        auto dsv = targets.depth->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
        scene->draw(rtv, dsv, w, h, camera, state.view, prof, props);
        if (panel) {
            panel->setRenderMs(8.0f);
            panel->frame(w, h, 1.f / 60.f, gpuName, hwRtSupported, state, camera.speed, w, h, w, h,
                         devices, {}, props, scene->hasOfficialProps());
            panel->draw(g.context, rtv);
        }
        g.context->Flush();
        g.context->FinishFrame();
        g.device->ReleaseStaleResources();
    }

    if (!cli.capturePath.empty()) {
        captureTextureToFile(g, targets.color, cli.capturePath);
        g.context->FinishFrame();
        g.device->ReleaseStaleResources();
        logMsg(LogLevel::Info, "Saved headless capture to ", cli.capturePath.u8string());
    }
    g.context->WaitForIdle();
    scene->flushShaderCache();
    return 0;
}

int runStandaloneWindowed(const CliArgs &cli, const fs::path &assetsRoot,
                          const RenderOptionsSchema &schema, const ReadOnlyHostSettings &hostCfg) {
    auto adapters = platform::enumerateAdapters(cli.dx12Debug, cli.allowSoftwareAdapter);
    auto activeAdapter = selectAdapter(adapters, cli.adapter);

    const unsigned winW = cli.sizeSpecified ? cli.width : 1280u;
    const unsigned winH = cli.sizeSpecified ? cli.height : 720u;
    platform::NativeWindow window(winW, winH, cli.noActivate, true, !cli.sizeSpecified && !cli.noActivate);

    platform::GraphicsContext g;
    platform::createGraphicsDevice(activeAdapter, cli.dx12Debug, g);
    logger().setGraphicsInfo(g.device->GetAdapterInfo().Description, platform::driverVersion(g.device));
    platform::createWindowSwapChain(g, window);

    bool hwRtSupported = g.supportsInlineRays();

    PanelState state;
    state.limits = Scene::limits(g.device, kSessionColorFormat);
    if (hostCfg.hasRenderSettings) state.applyJson(hostCfg.renderSettings, hwRtSupported);
    if (cli.tierSpecified || !hostCfg.hasRenderSettings) {
        state.tier = cli.tier;
        state.quality = Quality::preset(cli.tier);
    }
    if (!cli.msaaOverride.empty()) {
        json::Object patch;
        patch["msaa"] = cli.msaaOverride;
        state.applyJson(json::Value(std::move(patch)), hwRtSupported);
    }
    state.requestedRt = cli.rt >= 0 ? cli.rt : (hwRtSupported ? 2 : 1);
    state.rays = RaySettings::preset(state.requestedRt);
    state.venue = cli.venue;
    state.view = cli.view;
    state.camera = cli.camera;
    state.details = (cli.detailPanel == 1);
    state.rayDetails = (cli.detailPanel == 2);
    state.imageDetails = (cli.detailPanel == 3);
    state.apply(hwRtSupported);

    std::vector<std::string> devices;
    for (size_t i = 0; i < adapters.size(); ++i) {
        if (adapters[i].id == activeAdapter.id) state.device = static_cast<int>(i);
        devices.emplace_back(adapters[i].info.Description);
    }

    fs::path arenaFile = resolveArenaAssetPath(assetsRoot, cli.arenaId, cli.assetPath);
    std::string activeArenaId = arenaFile.parent_path().filename().u8string();
    const fs::path robotRoot = resolveRobotRoot(assetsRoot);
    for (size_t i = 0; i < schema.arenas.size(); ++i)
        if (schema.arenas[i].value == activeArenaId) state.arena = static_cast<int>(i);
    auto scene = std::make_unique<Scene>(g.device, g.context, kSessionColorFormat, arenaFile,
                                         state.limits.effective(state.quality), robotRoot,
                                         Scene::ProgressFn{}, adapterVramBytes(activeAdapter), cli.cacheDir);
    scene->setFullResRt(cli.rtFullRes);
    scene->onRayFailure([&](const std::string &) { hwRtSupported = false; state.apply(false); });
    scene->rays(state.rt);

    auto panel = std::make_unique<Overlay>(g.device, kSessionColorFormat, schema);
    auto monitor = std::make_unique<platform::SystemMonitor>(activeAdapter.luid);
    bool uiVisible = !cli.noUi;
    window.setUiEnabled(uiVisible);

    Camera camera;
    if (cli.camera != 1 || isMain7v7Arena(activeArenaId)) camera.preset(state.camera);
    else applyArenaOverviewCamera(camera, activeArenaId, state.fovDeg);
    PropState props;
    if (cli.propsPanel >= 0) { props.panel = true; props.tab = cli.propsPanel; }
    if (!cli.propEvents.empty()) props.configure(cli.propEvents);
    if (cli.advanceSec > 0.f) {
        const int steps = std::max(1, int(std::ceil(cli.advanceSec / 0.016f)));
        const float stepDt = cli.advanceSec / float(steps);
        for (int s = 0; s < steps; ++s) props.advance(stepDt);
    }

    OffscreenTargets targets;
    platform::FramePacer pacer;
    std::string gpuName(g.device->GetAdapterInfo().Description);
    bool needsWarmup = true;
    int frameCount = 0;
    long fps = 0;
    unsigned interval = 0;
    auto lastInput = Clock::now(), lastReport = lastInput;

    auto updateTitle = [&]() {
        std::ostringstream ss;
        ss << "SimMaster Render | " << gpuName << " | " << targets.width << "x" << targets.height
           << " | " << fps << " FPS";
        window.setTitle(ss.str());
    };

    auto switchDevice = [&](int idx) {
        window.cancelInput();
        window.setUiEnabled(false);
        monitor.reset();
        if (g.context) {
            g.context->SetRenderTargets(0, nullptr, nullptr, kSessionTransition);
            g.context->WaitForIdle();
        }
        panel.reset();
        scene.reset();
        targets.releaseAll(g);
        g.chain.Release();
        if (g.device) g.device->IdleGPU();
        g.context.Release();
        g.device.Release();
        activeAdapter = adapters.at(idx);
        platform::createGraphicsDevice(activeAdapter, cli.dx12Debug, g);
        logger().setGraphicsInfo(g.device->GetAdapterInfo().Description, platform::driverVersion(g.device));
        platform::createWindowSwapChain(g, window);
        hwRtSupported = g.supportsInlineRays();
        state.limits = Scene::limits(g.device, kSessionColorFormat);
        state.device = idx;
        state.apply(hwRtSupported);
        scene = std::make_unique<Scene>(g.device, g.context, kSessionColorFormat, arenaFile,
                                        state.limits.effective(state.quality), robotRoot,
                                        Scene::ProgressFn{}, adapterVramBytes(activeAdapter), cli.cacheDir);
        scene->setFullResRt(cli.rtFullRes);
        scene->onRayFailure([&](const std::string &) { hwRtSupported = false; state.apply(false); });
        scene->rays(state.rt);
        needsWarmup = true;
        gpuName = devices[idx];
        panel = std::make_unique<Overlay>(g.device, kSessionColorFormat, schema);
        monitor = std::make_unique<platform::SystemMonitor>(activeAdapter.luid);
        window.setUiEnabled(uiVisible);
        lastInput = Clock::now();
    };

    while (window.poll()) {
        const auto frameStart = Clock::now();
        auto [w, h] = window.size();
        if (!w || !h) {
            lastInput = Clock::now();
            std::this_thread::sleep_for(std::chrono::milliseconds(30));
            continue;
        }
        const auto &sc = g.chain->GetDesc();
        if (w != sc.Width || h != sc.Height) {
            g.context->SetRenderTargets(0, nullptr, nullptr, kSessionTransition);
            g.context->WaitForIdle();
            g.chain->Resize(w, h);
        }
        const auto [rw, rh] = renderSize(w, h);
        if (rw != targets.width || rh != targets.height) {
            targets.ensure(g, rw, rh, false);
            scene->resetHistory();
            if (needsWarmup) {
                scene->warmup(rw, rh, hwRtSupported);
                needsWarmup = false;
            }
            updateTitle();
        }

        window.setUiScale(w, h, w, h);
        const auto in = window.consumeInput();
        const float dt = std::chrono::duration<float>(frameStart - lastInput).count();
        lastInput = frameStart;

        if (in.toggleHud) {
            window.cancelInput();
            uiVisible = !uiVisible;
            window.setUiEnabled(uiVisible);
        }

        const auto old = state;
        if (uiVisible) {
            panel->frame(w, h, dt, gpuName, hwRtSupported, state, camera.speed, rw, rh, w, h,
                         devices, monitor->read(), props, scene->hasOfficialProps());
            window.setUiPanelRects(panel->mainRect, panel->propsRect);
        }
        state.apply(hwRtSupported);
        if (state.device != old.device) {
            try { switchDevice(state.device); }
            catch (const std::exception &ex) {
                logMsg(LogLevel::Error, "Adapter switch failed: ", ex.what());
                switchDevice(old.device);
            }
            continue;
        }
        if (state.arena != old.arena && state.arena >= 0 && state.arena < static_cast<int>(schema.arenas.size())) {
            const std::string nextId = schema.arenas[state.arena].value;
            const fs::path nextFile = resolveArenaAssetPath(assetsRoot, nextId, {});
            if (fs::is_regular_file(nextFile)) {
                g.context->SetRenderTargets(0, nullptr, nullptr, kSessionTransition);
                arenaFile = nextFile;
                activeArenaId = arenaFile.parent_path().filename().u8string();
                scene->switchArena(arenaFile);
                applyArenaOverviewCamera(camera, activeArenaId, state.fovDeg);
                continue;
            }
        }
        if (state.quality != old.quality) scene->quality(state.limits.effective(state.quality));
        if (state.targetFps != old.targetFps || state.vsync != old.vsync) pacer.reset();
        scene->rays(state.rt);

        if (state.camera && (state.locate || state.camera != old.camera)) {
            camera.preset(state.camera);
            if (state.locate && state.camera >= 4 && state.camera <= 8 && props.team != (state.camera == 7)) {
                camera.pos[0] *= -1.f;
                camera.pos[2] *= -1.f;
                camera.yaw += 3.14159265f;
            }
            state.locate = false;
            scene->resetHistory();
        }
        if (state.view != old.view) scene->resetHistory();
        if (std::abs(state.fovDeg - old.fovDeg) > 0.05f || state.preset != old.preset) {
            camera.setFovDeg(state.fovDeg);
            scene->resetHistory();
        }

        camera.update(in, std::min(dt, .12f));
        if (in.dx || in.dy || in.w || in.a || in.s || in.d || in.rise || in.descend) state.camera = 0;
        props.advance(std::min(dt, .12f));

        CameraProfile prof{state.preset, state.exposureMs, state.venue == 0, 0, 1.f, state.rays, state.imaging, state.plateMaterial, state.cncMaterial};
        auto rtv = targets.color->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET);
        auto dsv = targets.depth->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
        const auto drawStart = Clock::now();
        scene->draw(rtv, dsv, rw, rh, camera, state.view, prof, props);
        auto backBuffer = g.chain->GetCurrentBackBufferRTV();
        scene->display(targets.color->GetDefaultView(TEXTURE_VIEW_SHADER_RESOURCE), backBuffer);
        if (uiVisible) panel->draw(g.context, backBuffer);
        panel->setRenderMs(std::chrono::duration<float, std::milli>(Clock::now() - drawStart).count());

        platform::presentWindowSwapChain(g, state.vsync);
        scene->flushShaderCache();
        if (++frameCount == 1) window.showAfterFirstFrame(cli.noActivate);

        const auto now = Clock::now();
        ++interval;
        if (now - lastReport >= std::chrono::seconds(1)) {
            fps = std::lround(interval / std::chrono::duration<double>(now - lastReport).count());
            updateTitle();
            lastReport = now;
            interval = 0;
        }
        const double refreshHz = window.displayRefreshHz();
        const int effectiveTargetFps = state.targetFps > 0 ? state.targetFps
                                     : (refreshHz > 1.0 ? static_cast<int>(std::lround(refreshHz)) : 60);
        const bool capBelowRefresh = state.targetFps > 0 && refreshHz > 0 && state.targetFps < refreshHz - 1.5;
        if (!state.vsync || capBelowRefresh) pacer.wait(frameStart, effectiveTargetFps);
    }

    g.context->WaitForIdle();
    return 0;
}

} // namespace

int main(int argc, char **argv) {
    try {
        const auto rawCli = parseArgs(platform::commandLine(argc, argv));
        auto cli = rawCli;
        const fs::path exeDir = platform::executablePath().parent_path();
        const fs::path parentDir = (exeDir.filename() == "render" && exeDir.has_parent_path())
                                       ? exeDir.parent_path()
                                       : exeDir;
        const fs::path topDir = ((parentDir.filename() == "runtime" || parentDir.filename() == "app") && parentDir.has_parent_path())
                                    ? parentDir.parent_path()
                                    : parentDir;
        const fs::path assetsRoot = !cli.assetsDir.empty() && fs::is_directory(cli.assetsDir)
                                        ? cli.assetsDir
                                        : findAssetsRoot(exeDir);
        if (cli.cacheDir.empty()) {
            cli.cacheDir = !cli.configDir.empty() ? (cli.configDir / "cache") : (topDir / "cache");
        }

        if (cli.listAdapters) {
            const auto adapters = platform::enumerateAdapters(cli.dx12Debug, cli.allowSoftwareAdapter);
            for (size_t i = 0; i < adapters.size(); ++i) {
                const auto &ad = adapters[i];
                const auto &a = ad.info;
                const uint64_t vramBytes = adapterVramBytes(ad);
                const uint64_t vramMb = (vramBytes + (512ull * 1024ull)) / (1024ull * 1024ull);
                std::cout << "adapter[" << i << "]=" << a.Description
                          << " type=" << ad.typeName()
                          << " vram_mb=" << vramMb
                          << " hw_rt=" << ((a.RayTracing.CapFlags & RAY_TRACING_CAP_FLAG_INLINE_RAY_TRACING) ? "yes" : "no")
                          << '\n';
            }
            return 0;
        }

        const auto hostCfg = readHostSettingsReadOnly(cli.configDir, exeDir);

        const fs::path logDir = !cli.logDir.empty()    ? cli.logDir
                              : !cli.configDir.empty() ? (cli.configDir / "logs")
                                                       : (topDir / "logs");
        const LogLevel effectiveLevel = cli.hasLogLevel ? cli.logLevel : hostCfg.logLevel;
        const int maxTotalMb = cli.logMaxMb >= 0 ? cli.logMaxMb : hostCfg.logMaxTotalMb;
        const int retentionDays = cli.logRetentionDays >= 0 ? cli.logRetentionDays : hostCfg.logRetentionDays;
        logger().configure(logDir, effectiveLevel,
                           static_cast<uint64_t>(std::max(0, maxTotalMb)) * 1024ull * 1024ull,
                           RollingLogger::kDefaultMaxFileBytes,
                           retentionDays);
        platform::installCrashHandler();

        logMsg(LogLevel::Info, "render starting (pid=", platform::processId(),
               ", mode=", cli.hostPort ? "hosted" : (cli.headless ? "standalone-headless" : "standalone-windowed"),
               ", backend=", platform::graphicsBackendLabel(),
               ", logLevel=", logLevelName(effectiveLevel), ")");

        const auto schema = RenderOptionsSchema::loadOrDefault(assetsRoot);

        int code = 0;
        if (cli.hostPort > 0) code = runHosted(cli, assetsRoot, schema);
        else if (cli.headless) code = runStandaloneHeadless(cli, assetsRoot, schema, hostCfg);
        else code = runStandaloneWindowed(cli, assetsRoot, schema, hostCfg);

        logger().shutdown();
        return code;
    } catch (const std::exception &ex) {
        logMsg(LogLevel::Error, "[FATAL] Unhandled exception: ", ex.what());
        std::cerr << "render: " << ex.what() << '\n';
        logger().shutdown();
        return 1;
    }
}
