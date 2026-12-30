#include "payload.hpp"
#include <algorithm>
#include <cmath>
#include <type_traits>

namespace render {
namespace {
using json::Value;

const Value &section(const Value &parent, const char *key) {
    const auto &obj = required(parent, key);
    if (!obj.isObject()) throw std::invalid_argument(std::string("Invalid render section: ") + key);
    return obj;
}

bool flag(const Value &o, const char *key, bool fallback = false) {
    const auto *v = o.find(key);
    if (!v) return fallback;
    if (!v->isBool()) throw std::invalid_argument(std::string("Invalid render flag: ") + key);
    return v->asBool();
}

template <class T> T number(const Value &o, const char *key, T fallback, T lo, T hi) {
    const auto *v = o.find(key);
    if (!v) return fallback;
    const double value = v->asDouble();
    if (!v->isNumber() || !std::isfinite(value) || (std::is_integral_v<T> && std::floor(value) != value))
        throw std::invalid_argument(std::string("Invalid render number: ") + key);
    return static_cast<T>(std::clamp(value, double(lo), double(hi)));
}

void setImaging(ViewSettings &view, const Value &o, bool industrial, bool bloom) {
    const auto profile = field(o, "ispProfile").asString(industrial ? "hikvision-low-exp" : "clean");
    if (profile == "clean") view.preset = 0;
    else if (profile == "fpv-link") view.preset = 1;
    else if (profile == "hikvision-low-exp") view.preset = 2;
    else if (profile == "custom") view.preset = 3;
    else throw std::invalid_argument("Invalid camera ISP");
    auto &i = view.imaging;
    i = Imaging::preset(view.preset);
    i.automatic = view.preset != 2 && flag(o, "autoExposure", i.automatic);
    i.bloom = !industrial && bloom;
    view.delayMs = number(o, "delayMs", 0, 0, 250);
    view.exposureMs = number(o, "exposureMs", 2.f, .1f, 30.f);
    i.ev = number(o, "exposureEv", i.ev, -3.f, 3.f);
    i.gainDb = number(o, "gainDb", i.gainDb, 0.f, 24.f);
    i.temperature = number(o, "temperature", i.temperature, -.3f, .3f);
    i.tint = number(o, "tint", i.tint, -.2f, .2f);
    i.contrast = number(o, "contrast", i.contrast, .5f, 1.6f);
    i.saturation = number(o, "saturation", i.saturation, 0.f, 2.f);
    i.gamma = number(o, "gamma", i.gamma, .65f, 1.5f);
    i.strength = number(o, "bloomStrength", i.strength, 0.f, .45f);
    i.threshold = number(o, "bloomThreshold", i.threshold, .1f, 4.f);
}
} // namespace

void SessionSettings::apply(const json::Value &settings, RenderCapabilities caps) {
    const auto &q = section(settings, "quality");
    const auto &appearance = section(settings, "appearance");
    const auto &main = section(settings, "mainImaging");
    const auto &aux = section(settings, "aimbotImaging");
    const auto &preset = required(q, "preset").asString();
    if (preset != "low" && preset != "medium" && preset != "high" && preset != "ultra")
        throw std::invalid_argument("Invalid quality preset");

    ViewSettings base;
    base.quality = Quality::preset(preset == "low" ? 1 : preset == "medium" ? 2 : 3);
    base.quality.samples = !flag(q, "msaa") ? 1 : base.quality.samples < 4 ? 2 : 4;
    if (!flag(q, "shadows")) base.quality.shadow = 0;
    base.targetFps = number(q, "maxFps", 60, 0, 360);
    base.planarReflections = base.quality.pbr && caps.planarReflections && flag(q, "planarReflections");
    base.requestedRt = flag(q, "rayTracing") ? (preset == "ultra" ? 3 : 2) :
                       flag(q, "simulatedRayTracing") ? 1 : 0;
    base.apply(caps);
    base.stadium = field(settings, "venueId").asString() != "none";
    const auto &plate = field(appearance, "plateFinish").asString();
    base.plateMaterial = plate == "green" ? 2 : plate == "amber" ? 3 : plate == "matte" ? 1 : 0;
    base.cncMaterial = field(appearance, "cncFinish").asString() == "raw" ? 1 : 0;

    preview = flag(settings, "previewAimbotCamera");
    primary = sensor = base;
    setImaging(primary, preview ? aux : main, preview, base.quality.pbr && flag(q, "bloom"));
    setImaging(sensor, aux, true, false);
    const auto &cfg = field(settings, "industrial");
    if (!cfg.isNull() && !cfg.isObject()) throw std::invalid_argument("Invalid industrial camera");
    sensorWidth = number(cfg, "width", 1440, 64, 1440) & ~1u;
    sensorHeight = number(cfg, "height", 1080, 64, 1080) & ~1u;
    sensorFps = flag(cfg, "enabled") ? number(cfg, "targetFps", 60, 1, 120) : 0;
}
} // namespace render
