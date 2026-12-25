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
using namespace simrender;
namespace fs = std::filesystem;

namespace simrender {

platform::AdapterInfo selectAdapter(const std::vector<platform::AdapterInfo> &adapters, const std::string &choice) {
    if (adapters.empty()) throw std::runtime_error("No eligible graphics adapters available");
    for (auto type : {ADAPTER_TYPE_DISCRETE, ADAPTER_TYPE_INTEGRATED, ADAPTER_TYPE_SOFTWARE}) {
        for (const auto &adapter : adapters)
            if (adapter.info.Type == type && (choice == "auto" || choice == adapter.typeName())) return adapter;
    }
    unsigned idx = 0;
    const auto r = std::from_chars(choice.data(), choice.data() + choice.size(), idx);
    if (r.ec == std::errc{} && r.ptr == choice.data() + choice.size() && idx < adapters.size())
        return adapters[idx];
    throw std::runtime_error("Requested graphics adapter unavailable: " + choice);
}

void captureTextureToFile(platform::GraphicsContext &g, ITexture *source, const fs::path &path) {
    if (!g.device || !g.context || !source) throw std::runtime_error("Capture source unavailable");
    if (path.has_parent_path()) {
        std::error_code ec;
        fs::create_directories(path.parent_path(), ec);
    }
    auto desc = source->GetDesc();
    desc.Name = "Capture staging";
    desc.Usage = USAGE_STAGING;
    desc.BindFlags = BIND_NONE;
    desc.CPUAccessFlags = CPU_ACCESS_READ;
    desc.MiscFlags = MISC_TEXTURE_FLAG_NONE;
    RefCntAutoPtr<ITexture> staging;
    g.device->CreateTexture(desc, nullptr, &staging);
    if (!staging) throw std::runtime_error("Capture staging allocation failed");
    g.context->SetRenderTargets(0, nullptr, nullptr, kSessionTransition);
    g.context->CopyTexture(CopyTextureAttribs{source, kSessionTransition, staging, kSessionTransition});
    g.context->WaitForIdle();
    MappedTextureSubresource map{};
    g.context->MapTextureSubresource(staging, 0, 0, MAP_READ, MAP_FLAG_DO_NOT_WAIT, nullptr, map);
    if (!map.pData) throw std::runtime_error("Capture readback failed");
    const bool isBgra = (desc.Format == TEX_FORMAT_BGRA8_UNORM || desc.Format == TEX_FORMAT_BGRA8_UNORM_SRGB);
    writePngRgb24(path, desc.Width, desc.Height, static_cast<const uint8_t *>(map.pData),
                  static_cast<uint32_t>(map.Stride), isBgra);
    g.context->UnmapTextureSubresource(staging, 0, 0);
}

void OffscreenTargets::releaseAll(platform::GraphicsContext &g) {
    video.clear();
    if (g.context) {
        g.context->SetRenderTargets(0, nullptr, nullptr, kSessionTransition);
        g.context->WaitForIdle();
    }
    color.Release();
    depth.Release();
    for (int i = 0; i < 2; ++i) {
        staging[i].Release();
        fence[i].Release();
        fenceValue[i] = 0;
        slotPending[i] = false;
    }
    writeSlot = 0;
    width = height = 0;
}

void OffscreenTargets::ensure(platform::GraphicsContext &g, unsigned w, unsigned h, bool needStaging) {
    if (width == w && height == h && color && depth && (!needStaging || (staging[0] && staging[1] && fence[0] && fence[1]))) return;
    if (color || depth) releaseAll(g);

    TextureDesc td{};
    td.Name = "SimRender Color";
    td.Type = RESOURCE_DIM_TEX_2D;
    td.Width = w;
    td.Height = h;
    td.Format = kSessionColorFormat;
    td.BindFlags = BIND_RENDER_TARGET | BIND_SHADER_RESOURCE;
    g.device->CreateTexture(td, nullptr, &color);

    td.Name = "SimRender Depth";
    td.Format = TEX_FORMAT_D32_FLOAT;
    td.BindFlags = BIND_DEPTH_STENCIL;
    g.device->CreateTexture(td, nullptr, &depth);

    if (needStaging) {
        for (int i = 0; i < 2; ++i) {
            TextureDesc sd{};
            sd.Name = i == 0 ? "SimRender Readback Staging 0" : "SimRender Readback Staging 1";
            sd.Type = RESOURCE_DIM_TEX_2D;
            sd.Width = w;
            sd.Height = h;
            sd.Format = kSessionColorFormat;
            sd.Usage = USAGE_STAGING;
            sd.BindFlags = BIND_NONE;
            sd.CPUAccessFlags = CPU_ACCESS_READ;
            g.device->CreateTexture(sd, nullptr, &staging[i]);

            FenceDesc fd{};
            fd.Name = i == 0 ? "SimRender Readback Fence 0" : "SimRender Readback Fence 1";
            fd.Type = FENCE_TYPE_CPU_WAIT_ONLY;
            g.device->CreateFence(fd, &fence[i]);
        }
    }
    if (!color || !depth || (needStaging && (!staging[0] || !staging[1] || !fence[0] || !fence[1])))
        throw std::runtime_error("Cannot allocate offscreen render targets");

    auto rtv = color->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET);
    auto dsv = depth->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
    const float clear[4]{};
    g.context->SetRenderTargets(1, &rtv, dsv, kSessionTransition);
    g.context->ClearRenderTarget(rtv, clear, kSessionTransition);
    g.context->ClearDepthStencil(dsv, CLEAR_DEPTH_FLAG, 0.f, 0, kSessionTransition);
    g.context->SetRenderTargets(0, nullptr, nullptr, kSessionTransition);
    width = w;
    height = h;
}

platform::FenceWaitResult OffscreenTargets::copyToSharedMemorySync(platform::GraphicsContext &g, platform::SharedFramebuffer &shm) {
    // Scene load publishes an initial still before the live stream starts.
    video.clear();
    if (!color || !staging[0] || !fence[0] || !shm.isValid()) throw std::runtime_error("Incomplete shared framebuffer");
    g.context->SetRenderTargets(0, nullptr, nullptr, kSessionTransition);
    g.context->CopyTexture(CopyTextureAttribs{color, kSessionTransition, staging[0], kSessionTransition});
    const Uint64 sig = ++fenceValue[0];
    g.context->EnqueueSignal(fence[0], sig);
    g.context->Flush();
    const auto waitRes = platform::waitForFence(fence[0], sig, 5000);
    if (waitRes != platform::FenceWaitResult::Completed) {
        if (waitRes == platform::FenceWaitResult::DeviceRemoved) {
            logMsg(LogLevel::Error, "[FATAL] GPU DeviceRemoved during sync frame readback: ",
                   platform::describeDeviceRemovedReason(g.device));
        } else {
            logMsg(LogLevel::Error, "GPU fence wait timed out during sync frame readback (sig=", sig, ")");
        }
        return waitRes;
    }
    MappedTextureSubresource map{};
    g.context->MapTextureSubresource(staging[0], 0, 0, MAP_READ, MAP_FLAG_DO_NOT_WAIT, nullptr, map);
    if (!map.pData) throw std::runtime_error("GPU readback returned no frame");
    shm.publishFrame(static_cast<const uint8_t *>(map.pData), static_cast<uint32_t>(map.Stride), false);
    g.context->UnmapTextureSubresource(staging[0], 0, 0);
    slotPending[0] = slotPending[1] = false;
    writeSlot = 0;
    return platform::FenceWaitResult::Completed;
}

OffscreenTargets::ReadbackStatus OffscreenTargets::submitAndReadbackAsync(platform::GraphicsContext &g, platform::SharedFramebuffer &shm, int delayMs) {
    if (!color || !staging[0] || !staging[1] || !fence[0] || !fence[1] || !shm.isValid()) return {};
    const int cur = writeSlot;
    const int prev = 1 - writeSlot;

    if (slotPending[cur]) {
        const auto curWait = platform::waitForFence(fence[cur], fenceValue[cur], 5000);
        if (curWait != platform::FenceWaitResult::Completed) {
            if (curWait == platform::FenceWaitResult::DeviceRemoved) {
                logMsg(LogLevel::Error, "[FATAL] GPU DeviceRemoved while draining pending slot ", cur, ": ",
                       platform::describeDeviceRemovedReason(g.device));
            } else {
                logMsg(LogLevel::Error, "GPU fence timeout while draining pending slot ", cur);
            }
            return {curWait, 0.0};
        }
        slotPending[cur] = false;
    }

    g.context->SetRenderTargets(0, nullptr, nullptr, kSessionTransition);
    g.context->CopyTexture(CopyTextureAttribs{color, kSessionTransition, staging[cur], kSessionTransition});
    const Uint64 sig = ++fenceValue[cur];
    g.context->EnqueueSignal(fence[cur], sig);
    g.context->Flush();
    slotPending[cur] = true;

    double readbackMs = 0.0;
    if (slotPending[prev]) {
        const auto rbStart = Clock::now();
        const auto prevWait = platform::waitForFence(fence[prev], fenceValue[prev], 5000);
        if (prevWait != platform::FenceWaitResult::Completed) {
            if (prevWait == platform::FenceWaitResult::DeviceRemoved) {
                logMsg(LogLevel::Error, "[FATAL] GPU DeviceRemoved during async readback slot ", prev, ": ",
                       platform::describeDeviceRemovedReason(g.device));
            } else {
                logMsg(LogLevel::Error, "GPU fence timeout during async readback slot ", prev,
                       " (sig=", fenceValue[prev], ")");
            }
            return {prevWait, std::chrono::duration<double, std::milli>(Clock::now() - rbStart).count()};
        }
        MappedTextureSubresource map{};
        g.context->MapTextureSubresource(staging[prev], 0, 0, MAP_READ, MAP_FLAG_DO_NOT_WAIT, nullptr, map);
        if (map.pData) {
            const auto publish = [&](const uint8_t *data, unsigned stride) { shm.publishFrame(data, stride); };
            video.submit(static_cast<const uint8_t *>(map.pData), static_cast<unsigned>(map.Stride),
                         width * 4, height, delayMs, publish, delayMs ? Clock::now() : Clock::time_point{});
            g.context->UnmapTextureSubresource(staging[prev], 0, 0);
        }
        slotPending[prev] = false;
        readbackMs = std::chrono::duration<double, std::milli>(Clock::now() - rbStart).count();
    }

    writeSlot = prev;
    return {platform::FenceWaitResult::Completed, readbackMs};
}

fs::path resolveArenaAssetPath(const fs::path &assetsRoot, const std::string &arenaId, const fs::path &overridePath) {
    if (!overridePath.empty() && fs::is_regular_file(overridePath)) return overridePath;
    std::string clean = arenaId.empty() ? "rmuc2027_7v7" : arenaId;
    if (clean == "7v7" || clean == "rmuc2027" || clean == "rmuc2027_7v7") clean = "rmuc2027_7v7";
    else if (clean == "3v3" || clean == "rmul_3v3") clean = "rmul2027_3v3";
    else if (clean == "1v1" || clean == "rmul_1v1") clean = "rmul2027_1v1";
    else if (clean == "flat" || clean == "flat_lab") clean = "lab_flat";
    const fs::path candidate = assetsRoot / "arenas" / clean / "field.glb";
    if (fs::is_regular_file(candidate)) return candidate;
    return assetsRoot / "arenas" / "rmuc2027_7v7" / "field.glb";
}

fs::path resolveRobotRoot(const fs::path &assetsRoot) {
    return assetsRoot / "robots";
}

uint64_t adapterVramBytes(const platform::AdapterInfo &a) {
    return a.dedicatedVramBytes
               ? a.dedicatedVramBytes
               : (a.info.Memory.LocalMemory ? a.info.Memory.LocalMemory : a.info.Memory.UnifiedMemory);
}

std::vector<fs::path> lightweightArenaPaths(const fs::path &assetsRoot) {
    return {
        assetsRoot / "arenas" / "rmul2027_3v3" / "field.glb",
        assetsRoot / "arenas" / "rmul2027_1v1" / "field.glb",
        assetsRoot / "arenas" / "lab_flat" / "field.glb",
    };
}

void applyArenaOverviewCamera(Camera &camera, const std::string &arenaId, float fovDeg) {
    camera.setFovDeg(fovDeg);
    if (arenaId == "rmul2027_3v3") {
        camera.pos = {9.4f, 5.4f, -8.2f};
        const float dx = 0.f - camera.pos[0], dz = 0.f - camera.pos[2];
        camera.yaw = std::atan2(dx, dz);
        camera.pitch = std::atan2(0.35f - camera.pos[1], std::hypot(dx, dz));
    } else if (arenaId == "rmul2027_1v1") {
        camera.pos = {4.8f, 3.6f, -4.6f};
        const float dx = 0.f - camera.pos[0], dz = 0.f - camera.pos[2];
        camera.yaw = std::atan2(dx, dz);
        camera.pitch = std::atan2(0.25f - camera.pos[1], std::hypot(dx, dz));
    } else if (arenaId == "lab_flat") {
        camera.pos = {7.5f, 4.2f, -7.5f};
        const float dx = 0.f - camera.pos[0], dz = 0.f - camera.pos[2];
        camera.yaw = std::atan2(dx, dz);
        camera.pitch = std::atan2(0.30f - camera.pos[1], std::hypot(dx, dz));
    } else {
        camera.presetWithFov(1, fovDeg);
    }
}

} // namespace simrender
