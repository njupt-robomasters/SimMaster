#include "payload.hpp"
#include "industrial.hpp"
#include "telemetry.hpp"
#include "session_common.hpp"
#include "json.hpp"
#include "props.hpp"
#include "rpc.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

using namespace Diligent;
namespace fs = std::filesystem;

namespace render {

int runHosted(const CliArgs &cli, const fs::path &assetsRoot, const RenderOptionsSchema &schema) {
    platform::StdinEofWatcher stdinWatcher;
    stdinWatcher.start();

    RpcChannel rpc;
    if (!rpc.connect(cli.hostPort, 8000)) return 1;

    json::Value helloMsg;
    const int rx = rpc.tryReceive(helloMsg, 10000);
    if (rx <= 0) {
        logMsg(LogLevel::Error, "Timed out waiting for session.hello handshake");
        return 1;
    }
    const auto *methodVal = helloMsg.find("method");
    const auto *idVal = helloMsg.find("id");
    const auto *paramsVal = helloMsg.find("params");
    if (!methodVal || methodVal->asString() != "session.hello" || !idVal || !paramsVal) {
        logMsg(LogLevel::Error, "First RPC message must be session.hello");
        if (idVal) rpc.sendError(*idVal, -32600, "Expected session.hello");
        return 1;
    }
    const int protoVer = paramsVal->find("protocolVersion") ? paramsVal->find("protocolVersion")->asInt(0) : 0;
    constexpr int protocolVersion = 1;
    if (protoVer != protocolVersion) {
        logMsg(LogLevel::Error, "Protocol version mismatch: ", protoVer);
        rpc.sendError(*idVal, -32001, "Unsupported protocolVersion");
        return 1;
    }
    if (!cli.sessionToken.empty()) {
        const std::string gotTok = paramsVal->find("sessionToken") ? paramsVal->find("sessionToken")->asString() : "";
        if (gotTok != cli.sessionToken) {
            logMsg(LogLevel::Error, "Session token mismatch");
            rpc.sendError(*idVal, -32002, "Invalid sessionToken");
            return 1;
        }
    }

    unsigned winW = std::clamp(paramsVal->find("width") ? static_cast<unsigned>(paramsVal->find("width")->asInt(1280)) : cli.width, 64u, 7680u);
    unsigned winH = std::clamp(paramsVal->find("height") ? static_cast<unsigned>(paramsVal->find("height")->asInt(720)) : cli.height, 64u, 4320u);

    PanelState state;
    auto emitProgress = [&](const std::string &stage, const std::string &label, int percent, bool ready = false,
                            size_t tris = 0, int current = 0, int total = 0, bool coldCompile = false) {
        json::Object p;
        p["stage"] = stage;
        p["label"] = schema.text(label.c_str(), state.useChinese);
        p["percent"] = percent;
        p["ready"] = ready;
        if (current > 0) p["current"] = current;
        if (total > 0) p["total"] = total;
        p["coldCompile"] = coldCompile;
        if (tris > 0) p["triangleCount"] = static_cast<uint64_t>(tris);
        if (!rpc.sendNotification("load.progress", json::Value(std::move(p))))
            throw std::runtime_error("Lost control channel during scene load");
    };

    auto adapters = platform::enumerateAdapters(cli.dx12Debug, cli.allowSoftwareAdapter);
    auto activeAdapter = selectAdapter(adapters, cli.adapter);
    platform::GraphicsContext g;
    platform::createGraphicsDevice(activeAdapter, cli.dx12Debug, g);
    logger().setGraphicsInfo(g.device->GetAdapterInfo().Description, platform::driverVersion(g.device));
    bool hwRtSupported = g.supportsInlineRays();

    state.limits = Scene::limits(g.device, kSessionColorFormat);
    state.requestedRt = hwRtSupported ? 2 : 1;
    state.rays = RaySettings::preset(state.requestedRt);
    state.apply(hwRtSupported);
    if (auto *rs = paramsVal->find("renderSettings"); rs && rs->isObject()) {
        state.applyJson(*rs, hwRtSupported);
    }

    unsigned vpW, vpH;
    std::tie(vpW, vpH) = renderSize(winW, winH);
    const auto &gpu = g.device->GetAdapterInfo();
    logMsg(LogLevel::Info, "Selected GPU name=", gpu.Description, " vendor=", gpu.VendorId,
           " deviceId=", gpu.DeviceId, " driver=", platform::driverVersion(g.device),
           " vramMB=", adapterVramBytes(activeAdapter) / (1024 * 1024), " hwRT=", hwRtSupported,
           " render=", vpW, "x", vpH);

    uint32_t shmSeq = 0;
    platform::SharedFramebuffer shm;
    auto emitSurfaceReady = [&]() {
        json::Object p;
        p["sharedMemory"] = shmDescriptor(shm, shmSeq);
        p["renderWidth"] = vpW;
        p["renderHeight"] = vpH;
        p["windowWidth"] = winW;
        p["windowHeight"] = winH;
        rpc.sendNotification("surface.ready", json::Value(std::move(p)));
    };
    auto createShm = [&](unsigned w, unsigned h, bool notifyClient) {
        ++shmSeq;
        const std::string name = "simmaster_fb_" + std::to_string(platform::processId()) + "_" + std::to_string(shmSeq);
        if (!shm.create(name, w, h)) throw std::runtime_error("SharedFramebuffer creation failed: " + name);
        logMsg(LogLevel::Info, "Created SharedFramebuffer ", name, " (", w, "x", h,
               ", win=", winW, "x", winH, ", native)");
        if (notifyClient) emitSurfaceReady();
    };
    createShm(vpW, vpH, false);

    {
        json::Object res;
        res["protocolVersion"] = protocolVersion;
        res["pid"] = platform::processId();
        res["renderer"] = std::string(g.device->GetAdapterInfo().Description);
        res["driver"] = platform::driverVersion(g.device);
        res["backend"] = g.backendName;
        res["hwRtCapable"] = hwRtSupported;
        json::Array devArr;
        json::Array detailArr;
        int activeIdx = 0;
        for (size_t i = 0; i < adapters.size(); ++i) {
            const auto &a = adapters[i];
            if (a.id == activeAdapter.id) activeIdx = static_cast<int>(i);
            devArr.push_back(std::string(a.info.Description));
            const uint64_t vramBytes = adapterVramBytes(a);
            const bool rtCap = a.info.Features.RayTracing != DEVICE_FEATURE_STATE_DISABLED &&
                               (a.info.RayTracing.CapFlags & RAY_TRACING_CAP_FLAG_INLINE_RAY_TRACING) != 0;
            json::Object d;
            d["index"] = static_cast<int>(i);
            d["name"] = std::string(a.info.Description);
            d["type"] = a.typeName();
            d["vramMb"] = static_cast<uint64_t>((vramBytes + (512ull * 1024ull)) / (1024ull * 1024ull));
            d["hwRtCapable"] = rtCap;
            detailArr.push_back(std::move(d));
        }
        res["adapters"] = std::move(devArr);
        res["adapterDetails"] = std::move(detailArr);
        state.device = activeIdx;
        res["activeAdapterIndex"] = activeIdx;
        res["msaaSampleMask"] = static_cast<int>(state.limits.hdr & 15u);
        res["msaaBasicMask"] = static_cast<int>(state.limits.basic & 15u);
        res["renderWidth"] = vpW;
        res["renderHeight"] = vpH;
        res["sharedMemory"] = shmDescriptor(shm, shmSeq);
        if (!rpc.sendResult(*idVal, json::Value(std::move(res)))) {
            logMsg(LogLevel::Error, "session.hello reply failed; aborting before scene load");
            g.context->Flush();
            return 1;
        }
    }

    emitProgress("arenas", "renderHostClient.InitializingGraphics", 5);

    std::string activeArenaId = cli.arenaId;
    if (auto *aid = paramsVal->find("arenaId"); aid && aid->isString() && !aid->asString().empty()) {
        activeArenaId = aid->asString();
    }
    fs::path arenaFile = resolveArenaAssetPath(assetsRoot, activeArenaId, cli.assetPath);
    activeArenaId = arenaFile.parent_path().filename().u8string();
    const fs::path robotRoot = resolveRobotRoot(assetsRoot);
    auto progressCb = [&](const Scene::ProgressInfo &info) {
        emitProgress(info.stage, info.label, info.percent, false, 0,
                     info.current, info.total, info.coldCompile);
    };
    auto scene = std::make_unique<Scene>(
        g.device, g.context, kSessionColorFormat, arenaFile, state.limits.effective(state.quality),
        robotRoot, progressCb, adapterVramBytes(activeAdapter), cli.cacheDir);
    bool rayFailed = false;
    auto disableRays = [&](const std::string &reason) {
        rayFailed = true;
        hwRtSupported = false;
        state.requestedRt = state.rt = 0;
        state.rayCustom = false;
        state.rays = RaySettings::preset(0);
        state.apply(false);
        rpc.sendNotification("render.rayFallback", json::Object{
            {"reason", reason}, {"hwRtCapable", false}, {"rayTracing", "off"}});
    };
    scene->onRayFailure(disableRays);
    scene->setFullResRt(cli.rtFullRes);

    IndustrialCamera industrial;
    OffscreenTargets targets;
    targets.ensure(g, vpW, vpH, true);
    scene->rays(state.rt, progressCb);
    emitProgress("arenas", "splash.LoadingArenaAndProps", 83, false, 0, 0, 0, scene->isColdShaderCompile());

    emitProgress("shaders", "splash.CompilingShadersAndLighting", 86, false, 0, 0, 0, scene->isColdShaderCompile());
    Camera camera;
    applyArenaOverviewCamera(camera, activeArenaId, state.fovDeg);
    PropState props;
    if (const auto *authority = paramsVal->find("authoritativeProps"); authority && authority->asBool()) {
        props.authoritative = true;
        props.reset();
    }
    std::vector<RobotRenderState> lastRobots;
    std::vector<ProjectileRenderState> lastActiveProjectiles;
    std::vector<DebugIndicatorLine> lastDebugLines;
    std::array<ProjectileRenderState, MaxRestingSlots> restingSlots{};
    unsigned restingCount = 0;
    const auto clockOrigin = Clock::now();
    auto renderClock = [&] { return std::chrono::duration<float>(Clock::now() - clockOrigin).count(); };
    auto resetResting = [&] {
        restingCount = 0;
        if (scene) scene->resetResting();
    };
    auto storeResting = [&](unsigned slot, ProjectileRenderState shot) {
        if (slot > restingCount || slot >= MaxRestingSlots) return;
        shot.spawnClockSec = renderClock() - shot.ageSeconds;
        restingSlots[slot] = shot;
        restingCount = std::max(restingCount, slot + 1);
        if (scene) scene->setRestingSlot(slot, shot);
    };
    bool hasLastRobots = false;

    {
        const auto firstFrameStart = Clock::now();
        CameraProfile prof{state.preset, state.exposureMs, state.venue == 0, 0, 1.f, state.rays, state.imaging, state.plateMaterial, state.cncMaterial};
        auto rtv = targets.color->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET);
        auto dsv = targets.depth->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
        scene->draw(rtv, dsv, vpW, vpH, camera, state.view, prof, props);
        if (targets.copyToSharedMemorySync(g, shm) != platform::FenceWaitResult::Completed) {
            shm.destroy();
            rpc.disconnect();
            return 2;
        }
        g.context->FinishFrame();
        scene->flushShaderCache();
        g.device->ReleaseStaleResources();
        logMsg(LogLevel::Info, "first_frame_ms=",
               std::chrono::duration<double, std::milli>(Clock::now() - firstFrameStart).count());
    }
    scene->setStartupProgressCallback({});
    emitSurfaceReady();
    emitProgress("ready", "splash.Ready", 100, true, scene->triangleCount(), 0, 0, scene->isColdShaderCompile());
    logMsg(LogLevel::Info, "Hosted Render ready (render=", vpW, "x", vpH, ", rt=", state.rt, ")");

    auto monitor = std::make_unique<platform::SystemMonitor>(activeAdapter.luid, 350);
    platform::FramePacer pacer;
    auto lastFrameTime = Clock::now();
    FrameTelemetry telemetry;
    bool running = true;
    bool deviceRemoved = false;
    int consecutiveFenceTimeouts = 0;

    auto switchDevice = [&](int nextIdx) {
        if (nextIdx < 0 || nextIdx >= static_cast<int>(adapters.size()) || adapters[nextIdx].id == activeAdapter.id)
            return;
        monitor.reset();
        targets.releaseAll(g);
        industrial.releaseDevice(&g);
        scene.reset();
        if (g.device) g.device->IdleGPU();
        g.context.Release();
        g.device.Release();
        activeAdapter = adapters[nextIdx];
        platform::createGraphicsDevice(activeAdapter, cli.dx12Debug, g);
        logger().setGraphicsInfo(g.device->GetAdapterInfo().Description, platform::driverVersion(g.device));
        hwRtSupported = !rayFailed && g.supportsInlineRays();
        state.limits = Scene::limits(g.device, kSessionColorFormat);
        state.device = nextIdx;
        state.apply(hwRtSupported);
        scene = std::make_unique<Scene>(
            g.device, g.context, kSessionColorFormat, arenaFile, state.limits.effective(state.quality),
            robotRoot, Scene::ProgressFn{}, adapterVramBytes(activeAdapter), cli.cacheDir);
        scene->onRayFailure(disableRays);
        scene->setFullResRt(cli.rtFullRes);
        if (hasLastRobots) scene->setRobots(lastRobots);
        scene->setProjectiles(lastActiveProjectiles);
        scene->setDebugLines(lastDebugLines);
        for (unsigned slot = 0; slot < restingCount; ++slot)
            scene->setRestingSlot(slot, restingSlots[slot]);
        scene->rays(state.rt);
        targets.ensure(g, vpW, vpH, true);
        createShm(vpW, vpH, true);
        monitor = std::make_unique<platform::SystemMonitor>(activeAdapter.luid, 350);
        telemetry = {};
        logMsg(LogLevel::Info, "Switched GPU adapter to [", nextIdx, "] ", g.device->GetAdapterInfo().Description);
    };

    auto applyCameraPoseJson = [&](const json::Value &camParams) {
        if (auto *eye = camParams.find("eye"); eye && eye->isArray() && eye->asArray().size() == 3) {
            for (int k = 0; k < 3; ++k) {
                const double v = eye->asArray()[k].asDouble(camera.pos[k]);
                if (std::isfinite(v)) camera.pos[k] = std::clamp(static_cast<float>(v), -100000.f, 100000.f);
            }
        }
        if (auto *y = camParams.find("yaw")) {
            const double v = y->asDouble(camera.yaw);
            if (std::isfinite(v)) {
                constexpr double kTwoPi = 6.28318530717958647692;
                camera.yaw = static_cast<float>(std::remainder(v, kTwoPi));
            }
        }
        if (auto *p = camParams.find("pitch")) {
            const double v = p->asDouble(camera.pitch);
            if (std::isfinite(v)) camera.pitch = std::clamp(static_cast<float>(v), -1.56f, 1.56f);
        }
        if (auto *fov = camParams.find("fovDeg")) {
            const double v = fov->asDouble(state.fovDeg);
            if (std::isfinite(v)) {
                state.fovDeg = std::clamp(static_cast<float>(v), 45.f, 105.f);
                camera.setFovDeg(state.fovDeg);
            }
        }
    };

    auto hotSwapArena = [&](const std::string &requestedId, const fs::path &overridePath,
                            const json::Value *cameraObj, const json::Value *robotsContainer) -> double {
        const auto t0 = Clock::now();
        const fs::path nextFile = resolveArenaAssetPath(assetsRoot, requestedId, overridePath);
        if (!fs::is_regular_file(nextFile))
            throw std::runtime_error("Arena asset not found: " + nextFile.u8string());

        g.context->SetRenderTargets(0, nullptr, nullptr, kSessionTransition);
        for (int s = 0; s < 2; ++s) {
            if (targets.slotPending[s] && targets.fence[s]) {
                if (platform::waitForFence(targets.fence[s], targets.fenceValue[s], 5000) != platform::FenceWaitResult::Completed)
                    throw std::runtime_error("GPU fence did not complete during arena switch");
                targets.slotPending[s] = false;
            }
        }
        targets.writeSlot = 0;

        arenaFile = nextFile;
        activeArenaId = arenaFile.parent_path().filename().u8string();
        hasLastRobots = true;
        if (robotsContainer) {
            lastRobots = parseRobotsJson(*robotsContainer);
        } else {
            lastRobots.clear();
        }

        scene->switchArena(arenaFile);
        props.reset();
        scene->setRobots(lastRobots);
        resetResting();
        lastActiveProjectiles.clear();
        scene->setProjectiles({});
        if (cameraObj && cameraObj->isObject()) {
            applyCameraPoseJson(*cameraObj);
        } else {
            applyArenaOverviewCamera(camera, activeArenaId, state.fovDeg);
        }

        CameraProfile prof{state.preset, state.exposureMs, state.venue == 0, 0, 1.f, state.rays, state.imaging, state.plateMaterial, state.cncMaterial};
        auto rtv = targets.color->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET);
        auto dsv = targets.depth->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
        scene->draw(rtv, dsv, vpW, vpH, camera, state.view, prof, props);
        if (targets.copyToSharedMemorySync(g, shm) != platform::FenceWaitResult::Completed)
            throw std::runtime_error("Arena frame readback failed");
        g.context->FinishFrame();
        scene->flushShaderCache();
        g.device->ReleaseStaleResources();

        const double ms = std::chrono::duration<double, std::milli>(Clock::now() - t0).count();
        logMsg(LogLevel::Info, "Hot-swapped arena to ", activeArenaId, " in ", ms, " ms (tris=",
               scene->triangleCount(), ", bvh_tris=", scene->rayTriangleCount(), ", robots=", lastRobots.size(), ")");
        return ms;
    };

    auto lastPropsPush = lastFrameTime;
    int subframe = 0;
    int previousCadence = state.effectiveHostedFps();
    bool wasPropsAnimating = false;

    while (running && rpc.isConnected() && !stdinWatcher.eofReached()) {
        while (rpc.isConnected()) {
            json::Value msg;
            const int status = rpc.tryReceive(msg, 0);
            if (status == 0) break;
            if (status < 0) { running = false; break; }

            const std::string method = msg.find("method") ? msg.find("method")->asString() : "";
            const json::Value *id = msg.find("id");
            const json::Value emptyObj = json::Object{};
            const json::Value &params = msg.find("params") ? *msg.find("params") : emptyObj;

            try {
                if (method == "session.shutdown") {
                    if (id) rpc.sendResult(*id, json::Object{{"ok", true}});
                    running = false;
                    break;
                } else if (method == "industrial.configure") {
                    const auto result = industrial.configure(g, params);
                    if (id) rpc.sendResult(*id, result);
                } else if (method == "industrial.pose") {
                    industrial.pose(params);
                    if (id) rpc.sendResult(*id, json::Object{{"ok", true}});
                } else if (method == "render.applySettings") {
                    const auto oldQuality = state.quality;
                    const int oldDevice = state.device;
                    const int oldEffectiveFps = state.effectiveHostedFps();
                    state.applyJson(params, hwRtSupported);
                    if (rayFailed && state.requestedRt >= 2) {
                        state.requestedRt = 0;
                        state.rayCustom = false;
                        state.apply(false);
                    }
                    camera.setFovDeg(state.fovDeg);
                    if (state.device != oldDevice) {
                        try {
                            switchDevice(state.device);
                        } catch (const std::exception &ex) {
                            logMsg(LogLevel::Error, "Adapter switch failed: ", ex.what());
                            try {
                                switchDevice(oldDevice);
                            } catch (const std::exception &fallbackEx) {
                                logMsg(LogLevel::Error, "[FATAL] Fallback adapter restore failed: ", fallbackEx.what());
                                running = false;
                                break;
                            }
                        }
                    }
                    if (state.quality != oldQuality) scene->quality(state.limits.effective(state.quality));
                    if (state.effectiveHostedFps() != oldEffectiveFps) {
                        pacer.reset();
                        telemetry.reset();
                    }
                    scene->rays(state.rt);
                    if (id) {
                        json::Object out;
                        out["ok"] = true;
                        out["settings"] = state.toJson(hwRtSupported);
                        out["renderer"] = std::string(g.device->GetAdapterInfo().Description);
                        out["hwRtCapable"] = hwRtSupported;
                        out["msaaSampleMask"] = static_cast<int>(state.limits.hdr & 15u);
                        out["msaaBasicMask"] = static_cast<int>(state.limits.basic & 15u);
                        out["renderWidth"] = vpW;
                        out["renderHeight"] = vpH;
                        out["sharedMemory"] = shmDescriptor(shm, shmSeq);
                        rpc.sendResult(*id, json::Value(std::move(out)));
                    }
                } else if (method == "viewport.resize") {
                    if (!scene || !g.device || !g.context) {
                        if (id) rpc.sendError(*id, -32000, "Graphics context unavailable");
                        continue;
                    }
                    winW = std::clamp(static_cast<unsigned>(params.find("width") ? params.find("width")->asInt(int(winW)) : int(winW)), 64u, 7680u);
                    winH = std::clamp(static_cast<unsigned>(params.find("height") ? params.find("height")->asInt(int(winH)) : int(winH)), 64u, 4320u);
                    const auto [nw, nh] = renderSize(winW, winH);
                    if (nw != vpW || nh != vpH) {
                        vpW = nw;
                        vpH = nh;
                        targets.ensure(g, vpW, vpH, true);
                        createShm(vpW, vpH, true);
                        scene->resetHistory();
                    }
                    if (id) rpc.sendResult(*id, json::Object{{"ok", true}, {"renderWidth", vpW}, {"renderHeight", vpH}, {"sharedMemory", shmDescriptor(shm, shmSeq)}});
                } else if (method == "camera.set") {
                    if (auto *pr = params.find("preset")) {
                        if (auto *fov = params.find("fovDeg")) {
                            const double v = fov->asDouble(state.fovDeg);
                            if (std::isfinite(v))
                                state.fovDeg = std::clamp(static_cast<float>(v), 45.f, 105.f);
                        }
                        const int pIdx = std::clamp(pr->asInt(1), 1, 11);
                        camera.presetWithFov(pIdx, state.fovDeg);
                        const int team = params.find("team") ? params.find("team")->asInt(0) : 0;
                        if (pIdx >= 4 && pIdx <= 8 && team != (pIdx == 7)) {
                            camera.pos[0] *= -1.f;
                            camera.pos[2] *= -1.f;
                            camera.yaw += 3.14159265f;
                        }
                        if (scene) scene->resetHistory();
                    } else {
                        applyCameraPoseJson(params);
                    }
                    if (id) {
                        json::Object out;
                        out["ok"] = true;
                        out["eye"] = json::Array{camera.pos[0], camera.pos[1], camera.pos[2]};
                        out["yaw"] = camera.yaw;
                        out["pitch"] = camera.pitch;
                        out["fovDeg"] = state.fovDeg;
                        rpc.sendResult(*id, json::Value(std::move(out)));
                    }
                } else if (method == "arena.load") {
                    const std::string reqId = params.find("arenaId") ? params.find("arenaId")->asString() : "";
                    const fs::path reqPath = params.find("assetPath") && !params.find("assetPath")->asString().empty()
                                                 ? pathFromUtf8(params.find("assetPath")->asString())
                                                 : fs::path{};
                    const json::Value *camObj = params.find("camera");
                    const json::Value *robotsContainer = params.find("robots") ? &params : nullptr;
                    const double loadMs = hotSwapArena(reqId, reqPath, camObj, robotsContainer);
                    pacer.reset();
                    telemetry.reset();
                    if (id) {
                        json::Object out;
                        out["ok"] = true;
                        out["arenaId"] = activeArenaId;
                        out["hasProps"] = scene->hasOfficialProps();
                        out["hasVenue"] = scene->hasVenue();
                        out["triangleCount"] = static_cast<uint64_t>(scene->triangleCount());
                        out["bvhTriangleCount"] = static_cast<uint64_t>(scene->rayTriangleCount());
                        out["loadMs"] = loadMs;
                        rpc.sendResult(*id, json::Value(std::move(out)));
                    }
                } else if (method == "robots.setStates") {
                    lastRobots = parseRobotsJson(params);
                    hasLastRobots = true;
                    if (scene) scene->setRobots(lastRobots);
                    if (id) rpc.sendResult(*id, json::Object{{"ok", true}, {"count", static_cast<uint64_t>(lastRobots.size())}});
                } else if (method == "projectiles.setStates") {
                    const auto *reset = params.find("reset");
                    if ((reset && reset->asBool(false)) || params.find("resting")) resetResting();
                    parseRestingSlots(params.find("resting"), storeResting);
                    parseRestingSlots(params.find("restingAdded"), storeResting);
                    if (const auto *active = params.find("active"))
                        parsePackedActiveProjectiles(active, lastActiveProjectiles);
                    if (scene) scene->setProjectiles(lastActiveProjectiles);
                    if (id) rpc.sendResult(*id, json::Object{{"ok", true}, {"count", static_cast<uint64_t>(lastActiveProjectiles.size() + restingCount)}});
                } else if (method == "debug.setIndicators") {
                    parsePackedDebugLines(params.find("segments"), lastDebugLines);
                    if (scene) scene->setDebugLines(lastDebugLines);
                    if (id) rpc.sendResult(*id, json::Object{{"ok", true}, {"count", static_cast<uint64_t>(lastDebugLines.size())}});
                } else if (method == "props.setState") {
                    props.applyJson(params);
                    if (id) rpc.sendResult(*id, props.toJson());
                } else if (method == "props.applyDamage") {
                    const std::string kind = params.find("kind") ? params.find("kind")->asString() : "";
                    const int side = params.find("team") ? params.find("team")->asInt(0) : 0;
                    const int dmg = params.find("damage") ? params.find("damage")->asInt(0) : 0;
                    const int remaining = props.applyDamage(kind, side, dmg);
                    if (id) rpc.sendResult(*id, json::Object{{"ok", remaining >= 0}, {"remainingHp", remaining}, {"props", props.toJson()}});
                } else if (method == "props.getState") {
                    if (id) rpc.sendResult(*id, props.toJson());
                } else if (method == "log.setLevel") {
                    LogLevel nextLvl = logger().level();
                    if (auto *l = params.find("level"); l && parseLogLevel(l->asString(), nextLvl)) {
                        logger().setLevel(nextLvl);
                        logMsg(LogLevel::Info, "Log level updated via RPC to ", logLevelName(nextLvl));
                    }
                    if (auto *mb = params.find("maxTotalMb")) {
                        const int rawMb = mb->asInt(10);
                        const uint64_t capBytes = rawMb <= 0
                                                      ? 0ull
                                                      : static_cast<uint64_t>(std::clamp(rawMb, 1, 65536)) * 1024ull * 1024ull;
                        logger().setMaxTotalBytes(capBytes);
                    }
                    if (auto *rd = params.find("retentionDays")) {
                        logger().setRetentionDays(std::clamp(rd->asInt(7), 0, 3650));
                    }
                    if (id) rpc.sendResult(*id, json::Object{{"ok", true}, {"level", logLevelName(logger().level())}});
                } else if (method == "frame.capture") {
                    const std::string outPath = params.find("path") ? params.find("path")->asString() : "";
                    if (outPath.empty()) {
                        if (id) rpc.sendError(*id, -32602, "Missing path");
                    } else if (!scene || !targets.color || !targets.depth || !g.device || !g.context) {
                        if (id) rpc.sendError(*id, -32000, "Render targets unavailable");
                    } else {
                        CameraProfile prof{state.preset, state.exposureMs, state.venue == 0, 0, 1.f, state.rays, state.imaging, state.plateMaterial, state.cncMaterial};
                        auto rtv = targets.color->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET);
                        auto dsv = targets.depth->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
                        scene->draw(rtv, dsv, vpW, vpH, camera, state.view, prof, props);
                        captureTextureToFile(g, targets.color, pathFromUtf8(outPath));
                        g.context->FinishFrame();
                        scene->flushShaderCache();
                        g.device->ReleaseStaleResources();
                        if (id) {
                            json::Array profiles;
                            for (const auto &profile : scene->drawnRobotProfiles()) profiles.emplace_back(profile);
                            rpc.sendResult(*id, json::Object{{"ok", true}, {"path", outPath}, {"profiles", std::move(profiles)}});
                        }
                    }
                } else {
                    if (id) rpc.sendError(*id, -32601, "Method not found: " + method);
                }
            } catch (const std::exception &ex) {
                logMsg(LogLevel::Error, "RPC ", method, " error: ", ex.what());
                if (id) rpc.sendError(*id, -32000, ex.what());
            }
        }
        if (!running || !rpc.isConnected()) break;

        const auto frameStart = Clock::now();
        const float dt = std::clamp(std::chrono::duration<float>(frameStart - lastFrameTime).count(), 0.001f, 0.1f);
        lastFrameTime = frameStart;
        if (scene) scene->setRenderClock(renderClock());
        // With frontend authority, advance only the LED clock. Keep the local
        // integrator for standalone RPC demos that never receive frame snapshots.
        props.advance(dt);
        const bool propsAnimatingNow = props.isAnimating();
        if (propsAnimatingNow) {
            if (std::chrono::duration<double, std::milli>(frameStart - lastPropsPush).count() >= 16.0) {
                rpc.sendNotification("props.state", props.toJson());
                lastPropsPush = frameStart;
            }
        } else if (wasPropsAnimating) {
            rpc.sendNotification("props.state", props.toJson());
            lastPropsPush = frameStart;
        }
        wasPropsAnimating = propsAnimatingNow;

        // Run additional camera-only ticks between viewport frames. Keep telemetry,
        // viewport delay buffers and temporal history on their own frame clock.
        const int viewportFps = state.effectiveHostedFps();
        const int cadence = industrial.cadence(state);
        if (cadence != previousCadence) {
            previousCadence = cadence;
            pacer.reset();
            subframe = 0;
        }
        auto captureSensor = [&] {
            try {
                industrial.tick(g, *scene, state, props);
            } catch (const std::exception &e) {
                industrial.releaseDevice();
                logMsg(LogLevel::Warn, "Industrial camera frame skipped: ", e.what());
            }
        };
        if (subframe > 0) {
            --subframe;
            captureSensor();
            g.context->Flush();
            g.context->FinishFrame();
            g.device->ReleaseStaleResources();
            pacer.wait(frameStart, cadence);
            continue;
        }
        subframe = cadence / viewportFps - 1;
        const auto renderStart = Clock::now();
        double readbackMs = 0.0;
        try {
            if (!scene || !targets.color || !targets.depth || !g.device || !g.context) {
                logMsg(LogLevel::Error, "[FATAL] Hosted render loop lost graphics context; exiting");
                running = false;
                break;
            }
            CameraProfile prof{state.preset, state.exposureMs, state.venue == 0, 0, 1.f, state.rays, state.imaging, state.plateMaterial, state.cncMaterial};
            auto rtv = targets.color->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET);
            auto dsv = targets.depth->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
            scene->draw(rtv, dsv, vpW, vpH, camera, state.view, prof, props);
            const auto rb = targets.submitAndReadbackAsync(g, shm, state.delayMs);
            readbackMs = rb.readbackMs;
            if (rb.result == platform::FenceWaitResult::DeviceRemoved) {
                deviceRemoved = true;
                running = false;
                break;
            }
            if (rb.result == platform::FenceWaitResult::Timeout) {
                if (++consecutiveFenceTimeouts >= 3) {
                    logMsg(LogLevel::Error, "[FATAL] Repeated GPU fence timeouts (", consecutiveFenceTimeouts, "); exiting cleanly");
                    deviceRemoved = true;
                    running = false;
                    break;
                }
            } else {
                consecutiveFenceTimeouts = 0;
            }
            if (industrial.enabled()) {
                const double workMs = std::chrono::duration<double, std::milli>(Clock::now() - renderStart).count();
                if (workMs > 1000.0 / viewportFps) industrial.viewportOverrun();
                captureSensor();
                g.context->Flush();
            }
            g.context->FinishFrame();
            if (rb.result == platform::FenceWaitResult::Completed && rb.readbackMs > 0) scene->flushShaderCache();
            g.device->ReleaseStaleResources();
        } catch (const std::exception &ex) {
            logMsg(LogLevel::Error, "[FATAL] Render frame exception: ", ex.what());
            running = false;
            break;
        }

        const double renderMs = std::chrono::duration<double, std::milli>(Clock::now() - renderStart).count();
        telemetry.finish(frameStart, renderMs, readbackMs, pacer, cadence, monitor.get(), vpW, vpH,
                         *scene, g.device, g.backendName, hwRtSupported, state.rt, props, rpc);
    }

    if (stdinWatcher.eofReached()) logMsg(LogLevel::Info, "Parent stdin EOF detected; exiting cleanly");
    monitor.reset();
    if (!deviceRemoved) {
        industrial.releaseDevice(&g);
        targets.releaseAll(g);
    }
    shm.destroy();
    rpc.disconnect();
    return deviceRemoved ? 2 : 0;
}

} // namespace render
