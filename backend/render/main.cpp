#include "json.hpp"
#include "logger.hpp"
#include "options.hpp"
#if RENDER_STANDALONE_UI
#include "overlay.hpp"
#endif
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

bool isMain7v7Arena(const std::string &id) {
    return id == "rmuc2027_7v7";
}

#if RENDER_STANDALONE_UI
PanelState initStandalonePanelState(const CliArgs &cli, platform::GraphicsContext &g,
                                    const ReadOnlyHostSettings &hostCfg, bool hwRtSupported) {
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
    state.requestedRt = cli.rt >= 0 ? cli.rt : (hwRtSupported ? 2 : 0);
    state.rays = RaySettings::preset(state.requestedRt);
    if (cli.rtAoSamples >= 0) {
        state.rays.ao = cli.rtAoSamples;
        state.rayCustom = true;
    }
    state.venueId = cli.venueId;
    state.view = cli.view;
    state.camera = cli.camera;
    state.details = (cli.detailPanel == 1);
    state.rayDetails = (cli.detailPanel == 2);
    state.imageDetails = (cli.detailPanel == 3);
    state.hint = cli.hintPreview;
    state.apply(hwRtSupported);
    return state;
}

int runStandaloneHeadless(const CliArgs &cli, const fs::path &assetsRoot,
                          const RenderOptionsSchema &schema, const ReadOnlyHostSettings &hostCfg) {
    auto adapters = platform::enumerateAdapters(cli.dx12Debug, cli.allowSoftwareAdapter);
    auto activeAdapter = selectAdapter(adapters, cli.adapter);
    platform::GraphicsContext g;
    platform::createGraphicsDevice(activeAdapter, cli.dx12Debug, g);
    logger().setGraphicsInfo(g.device->GetAdapterInfo().Description, platform::driverVersion(g.device));

    bool hwRtSupported = g.supportsInlineRays();
    PanelState state = initStandalonePanelState(cli, g, hostCfg, hwRtSupported);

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
        CameraProfile prof{state.preset, state.exposureMs, state.venueId, state.rays, state.imaging, true};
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
    PanelState state = initStandalonePanelState(cli, g, hostCfg, hwRtSupported);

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
                scene->warmup(rw, rh, hwRtSupported, state.venueId);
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

        CameraProfile prof{state.preset, state.exposureMs, state.venueId, state.rays, state.imaging, true};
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
#else
int runStandaloneHeadless(const CliArgs &cli, const fs::path &assetsRoot) {
    auto adapters = platform::enumerateAdapters(cli.dx12Debug, cli.allowSoftwareAdapter);
    auto activeAdapter = selectAdapter(adapters, cli.adapter);
    platform::GraphicsContext g;
    platform::createGraphicsDevice(activeAdapter, cli.dx12Debug, g);
    logger().setGraphicsInfo(g.device->GetAdapterInfo().Description, platform::driverVersion(g.device));

    bool hwRtSupported = g.supportsInlineRays();
    Quality quality = Quality::preset(cli.tier);
    if (cli.msaaOverride == "off") quality.samples = 1;
    else if (cli.msaaOverride == "2") quality.samples = 2;
    else if (cli.msaaOverride == "4") quality.samples = 4;
    else if (cli.msaaOverride == "8") quality.samples = 8;
    const auto limits = Scene::limits(g.device, kSessionColorFormat);
    quality = limits.effective(quality);

    int requestedRt = cli.rt >= 0 ? cli.rt : (hwRtSupported ? 2 : 0);
    int effectiveRt = (quality.pbr && hwRtSupported) ? requestedRt : 0;
    RaySettings rays = RaySettings::preset(effectiveRt);
    if (cli.rtAoSamples >= 0) rays.ao = cli.rtAoSamples;
    int view = (cli.view == 7 && effectiveRt < 2) ? 1 : cli.view;

    const fs::path arenaFile = resolveArenaAssetPath(assetsRoot, cli.arenaId, cli.assetPath);
    const std::string activeArenaId = arenaFile.parent_path().filename().u8string();
    const fs::path robotRoot = resolveRobotRoot(assetsRoot);
    auto scene = std::make_unique<Scene>(g.device, g.context, kSessionColorFormat, arenaFile,
                                         quality, robotRoot, Scene::ProgressFn{},
                                         adapterVramBytes(activeAdapter), cli.cacheDir);
    scene->setFullResRt(cli.rtFullRes);
    scene->onRayFailure([&](const std::string &) {
        hwRtSupported = false;
        effectiveRt = 0;
        if (view == 7) view = 1;
    });
    scene->rays(effectiveRt);

    const auto [w, h] = renderSize(cli.width, cli.height);
    OffscreenTargets targets;
    targets.ensure(g, w, h, false);

    Camera camera;
    const Imaging imaging = Imaging::preset(0);
    if (cli.camera != 1 || isMain7v7Arena(activeArenaId)) camera.preset(cli.camera);
    else applyArenaOverviewCamera(camera, activeArenaId, imaging.fovDeg);
    PropState props;
    if (!cli.propEvents.empty()) props.configure(cli.propEvents);
    if (cli.advanceSec > 0.f) {
        const int steps = std::max(1, int(std::ceil(cli.advanceSec / 0.016f)));
        const float stepDt = cli.advanceSec / float(steps);
        for (int s = 0; s < steps; ++s) props.advance(stepDt);
    }

    for (int f = 0; f < 4; ++f) {
        CameraProfile prof{0, 2.f, cli.venueId, rays, imaging, true};
        auto rtv = targets.color->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET);
        auto dsv = targets.depth->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
        scene->draw(rtv, dsv, w, h, camera, view, prof, props);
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
#endif

} // namespace

int main(int argc, char **argv) {
    try {
        const auto rawCli = parseArgs(platform::commandLine(argc, argv));
        auto cli = rawCli;
        if (cli.listAdapters) {
            const auto adapters = platform::enumerateAdapters(cli.dx12Debug, cli.allowSoftwareAdapter);
            std::cout << json::stringify(describe(describeDiligent(adapters))) << '\n';
            return 0;
        }

        const fs::path exeDir = platform::executablePath().parent_path();
        const fs::path parentDir = (exeDir.filename() == "render" && exeDir.has_parent_path())
                                       ? exeDir.parent_path()
                                       : exeDir;
        const fs::path topDir = ((parentDir.filename() == "runtime" || parentDir.filename() == "app") && parentDir.has_parent_path())
                                    ? parentDir.parent_path()
                                    : parentDir;
        const fs::path assetsRoot = cli.assetsDir.empty() ? findAssetsRoot(exeDir) : cli.assetsDir;
        if (cli.cacheDir.empty()) {
            cli.cacheDir = !cli.configDir.empty() ? (cli.configDir / "cache") : (topDir / "cache");
        }

        const auto hostCfg = cli.hostPort ? ReadOnlyHostSettings{} : readHostSettingsReadOnly(cli.configDir, exeDir);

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
               ", mode=", cli.hostPort ? "hosted" : (cli.headless || !cli.capturePath.empty() ? "standalone-headless" : "standalone-windowed"),
               ", backend=", platform::graphicsBackendLabel(),
               ", logLevel=", logLevelName(effectiveLevel), ")");

        int code = 0;
        if (cli.hostPort > 0) {
            code = runHosted(cli, assetsRoot);
        } else {
            cli.venueId = standaloneVenue(cli.venueId, hostCfg.renderSettings);
#if RENDER_STANDALONE_UI
            const auto schema = RenderOptionsSchema::loadOrDefault(assetsRoot);
            code = (cli.headless || !cli.capturePath.empty())
                       ? runStandaloneHeadless(cli, assetsRoot, schema, hostCfg)
                       : runStandaloneWindowed(cli, assetsRoot, schema, hostCfg);
#else
            if (!cli.headless && cli.capturePath.empty()) {
                std::cerr << "Render standalone UI is disabled in this build; use --host-port, --headless, or --capture <file.png>.\n";
                code = 2;
            } else {
                code = runStandaloneHeadless(cli, assetsRoot);
            }
#endif
        }

        logger().shutdown();
        return code;
    } catch (const std::exception &ex) {
        logMsg(LogLevel::Error, "[FATAL] Unhandled exception: ", ex.what());
        std::cerr << "render: " << ex.what() << '\n';
        logger().shutdown();
        return 1;
    }
}
