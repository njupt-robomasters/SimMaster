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
    i.bloom = !industrial && view.preset != 2 && bloom;
    i.white = !industrial && view.preset != 2 && i.white;
    view.delayMs = number(o, "delayMs", 0, 0, 250);
    i.ev = number(o, "exposureEv", i.ev, i.automatic ? -3.f : -8.f, 3.f);
    // Manual SRF2 cameras use the Web industrial reference, 16 ms at 0 EV.
    const float fallbackMs = !i.automatic && o.find("exposureEv") ?
        std::clamp(16.f * std::exp2(i.ev), .1f, 30.f) : 2.f;
    view.exposureMs = number(o, "exposureMs", fallbackMs, .1f, 30.f);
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
    base.requestedRt = flag(q, "rayTracing") ? (preset == "ultra" ? 3 : 2) : 0;
    base.apply(caps);
    if (const auto *venue = settings.find("venueId")) {
        if (!validAssetId(venue->asString())) throw std::invalid_argument("Invalid venue ID");
        base.venueId = canonicalVenue(venue->asString());
    }

    preview = flag(settings, "previewAimbotCamera");
    primary = sensor = base;
    sensor.planarReflections = false;
    setImaging(primary, preview ? aux : main, preview, base.quality.pbr && flag(q, "bloom"));
    setImaging(sensor, aux, true, false);
}
} // namespace render
