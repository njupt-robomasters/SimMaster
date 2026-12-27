#include "industrial.hpp"
#include "payload.hpp"

#include <algorithm>
#include <charconv>
#include <cmath>
#include <stdexcept>

using namespace Diligent;

namespace render {
namespace {
const json::Value &required(const json::Value &params, const char *key) {
    const auto *value = params.find(key);
    if (!value) throw std::invalid_argument(std::string("Missing industrial camera parameter: ") + key);
    return *value;
}

std::array<float, 3> vectorParam(const json::Value &params, const char *key) {
    const auto &values = required(params, key).asArray();
    if (values.size() != 3) throw std::invalid_argument("Expected three camera coordinates");
    std::array<float, 3> result{};
    for (size_t i = 0; i < result.size(); ++i) {
        result[i] = static_cast<float>(values[i].asDouble());
        if (!std::isfinite(result[i])) throw std::invalid_argument("Invalid camera coordinates");
    }
    return result;
}
} // namespace

json::Value IndustrialCamera::configure(platform::GraphicsContext &g, const json::Value &params) {
    if (!required(params, "enabled").asBool()) {
        releaseDevice(&g);
        pixels.destroy();
        fps = 0;
        pacer.configure(0);
        return json::Object{{"enabled", false}};
    }
    const int w = required(params, "width").asInt(), h = required(params, "height").asInt();
    const int rate = required(params, "fps").asInt();
    const double exposure = required(params, "exposureUs").asDouble();
    const double gain = required(params, "gainDb").asDouble();
    const auto &owner = required(params, "owner").asString();
    const auto &arenaId = required(params, "arenaId").asString();
    if (w < 64 || w > 1440 || h < 64 || h > 1080 || ((w | h) & 1) || rate < 10 || rate > 240 ||
        exposure < 10 || exposure > 1000000 || gain < 0 || gain > 48 || owner.empty() || arenaId.empty())
        throw std::invalid_argument("Invalid industrial camera parameters");

    const unsigned uw = static_cast<unsigned>(w);
    const unsigned uh = static_cast<unsigned>(h);
    const bool reuseSurface = targets && targets->width == uw && targets->height == uh &&
                              pixels.isValid() && pixels.width() == uw && pixels.height() == uh;
    if (!reuseSurface) {
        auto next = std::make_unique<OffscreenTargets>();
        next->ensure(g, uw, uh, true);
        const uint32_t nextRevision = revision + 1;
        const auto name = "simmaster_cam_" + std::to_string(platform::processId()) + "_" + std::to_string(nextRevision);
        platform::SharedFramebuffer nextPixels;
        if (!nextPixels.create(name, next->width, next->height)) {
            next->releaseAll(g);
            throw std::runtime_error("Camera framebuffer allocation failed");
        }
        if (targets) targets->releaseAll(g);
        targets = std::move(next);
        pixels.swap(nextPixels);
        nextPixels.destroy();
        revision = nextRevision;
    }
    // Old transfers must drain even when a new camera reuses the same dimensions.
    discard = targets->slotPending;
    pending = false;
    pacer.configure(rate);
    view.owner = owner;
    arena = arenaId;
    profile.imaging = Imaging::preset(2);
    profile.imaging.gainDb = static_cast<float>(gain);
    profile.exposureMs = static_cast<float>(exposure * .001);
    if (const auto *ae = params.find("autoExposure"))
        profile.imaging.automatic = ae->asBool(false);
    if (const auto *ev = params.find("exposureEv")) {
        const double evVal = ev->asDouble(0.0);
        if (std::isfinite(evVal))
            profile.imaging.ev = std::clamp(static_cast<float>(evVal), -6.f, 6.f);
    }
    if (const auto *fov = params.find("fovDeg")) {
        const double fovVal = fov->asDouble(profile.imaging.fovDeg);
        if (std::isfinite(fovVal))
            profile.imaging.fovDeg = std::clamp(static_cast<float>(fovVal), 20.f, 120.f);
    }
    camera.setFovDeg(profile.imaging.fovDeg);
    fps = rate;
    return json::Object{{"enabled", true}, {"sharedMemory", shmDescriptor(pixels, revision)}};
}

void IndustrialCamera::pose(const json::Value &params) {
    if (!fps) return;
    const auto &ns = required(params, "timestampNs").asString();
    const auto parsed = std::from_chars(ns.data(), ns.data() + ns.size(), timestamp);
    if (parsed.ec != std::errc{} || parsed.ptr != ns.data() + ns.size())
        throw std::invalid_argument("Invalid camera timestamp");
    view.eye = vectorParam(params, "eye");
    view.forward = vectorParam(params, "forward");
    view.right = vectorParam(params, "right");
    view.up = vectorParam(params, "up");
    if (const auto *fov = params.find("fovDeg")) {
        const double fovVal = fov->asDouble(profile.imaging.fovDeg);
        if (std::isfinite(fovVal)) {
            const float clamped = std::clamp(static_cast<float>(fovVal), 20.f, 120.f);
            if (std::abs(clamped - profile.imaging.fovDeg) > 1e-3f) {
                profile.imaging.fovDeg = clamped;
                camera.setFovDeg(clamped);
            }
        }
    }
    pending = true;
    pacer.pose(Clock::now());
}

void IndustrialCamera::releaseDevice(platform::GraphicsContext *g) {
    if (targets && g) targets->releaseAll(*g);
    targets.reset();
    pending = false;
    discard = {};
    pacer.configure(fps);
}

void IndustrialCamera::tick(platform::GraphicsContext &g, Scene &scene, const PanelState &state, const PropState &props) {
    if (!fps || !pixels.isValid()) return;
    if (!targets) {
        if (!pending) return;
        targets = std::make_unique<OffscreenTargets>();
        targets->ensure(g, pixels.width(), pixels.height(), true);
    }
    auto &t = *targets;
    // Poll the older slot first. Never wait on the sensor GPU fence in the viewport loop.
    for (const auto slot : {t.writeSlot, 1 - t.writeSlot}) {
        if (!t.slotPending[slot]) continue;
        const uint64_t completed = t.fence[slot]->GetCompletedValue();
        if (completed == UINT64_MAX) {
            releaseDevice();
            throw std::runtime_error("Industrial camera GPU DeviceRemoved");
        }
        if (completed < t.fenceValue[slot]) break;
        if (discard[slot] || scene.arenaId() != arena) {
            discard[slot] = false;
            t.slotPending[slot] = false;
            continue;
        }
        MappedTextureSubresource map{};
        g.context->MapTextureSubresource(t.staging[slot], 0, 0, MAP_READ, MAP_FLAG_DO_NOT_WAIT, nullptr, map);
        if (!map.pData) break;
        pixels.publishFrame(static_cast<const uint8_t *>(map.pData), static_cast<uint32_t>(map.Stride), false, slotTimes[slot]);
        g.context->UnmapTextureSubresource(t.staging[slot], 0, 0);
        t.slotPending[slot] = false;
    }
    const int slot = t.writeSlot;
    if (!pending || scene.arenaId() != arena) return;
    const auto now = Clock::now();
    if (t.slotPending[slot]) {
        pacer.backPressure(now);
        return;
    }
    if (!pacer.consume(now, state.rt >= 2)) return;
    profile.stadium = state.venue == 0;
    profile.plateMaterial = state.plateMaterial;
    profile.cncMaterial = state.cncMaterial;
    scene.draw(t.color->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET), t.depth->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL),
               t.width, t.height, camera, 1, profile, props, &view);
    g.context->CopyTexture(CopyTextureAttribs{t.color, kSessionTransition, t.staging[slot], kSessionTransition});
    g.context->EnqueueSignal(t.fence[slot], ++t.fenceValue[slot]);
    t.slotPending[slot] = true;
    slotTimes[slot] = timestamp;
    t.writeSlot = 1 - slot;
    pending = false;
}

} // namespace render
