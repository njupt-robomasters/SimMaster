#include "payload.hpp"
#include <algorithm>

namespace render {
void SessionSettings::apply(const json::Value &settings, bool hardwareRt) {
    const auto &q = required(settings, "quality");
    const auto &appearance = required(settings, "appearance");
    const auto &main = required(settings, "mainImaging");
    const auto &aux = required(settings, "aimbotImaging");
    if (!q.isObject() || !appearance.isObject() || !main.isObject() || !aux.isObject())
        throw std::invalid_argument("Expected render quality, appearance and imaging objects");
    preview = field(settings, "previewAimbotCamera").asBool();
    auto preset = field(q, "preset").asString();
    const auto &plate = field(appearance, "plateFinish").asString();
    const auto &cnc = field(appearance, "cncFinish").asString();
    auto configure = [&](PanelState &p, const json::Value &imaging, bool industrial) {
        // The desktop panel has additional keys. Never let a camera preset
        // override device selection, scene quality, material or system settings.
        json::Object options;
        for (const auto *name : {"autoExposure", "exposureEv", "exposureMs", "gainDb", "temperature", "tint",
                                 "contrast", "saturation", "gamma", "bloomStrength", "bloomThreshold", "delayMs"})
            if (const auto *v = imaging.find(name)) options.emplace(name, *v);
        auto isp = field(imaging, "ispProfile").asString();
        options["imagingPreset"] = isp == "hikvision-low-exp" ? "hikvision" :
            isp == "fpv-link" ? "fpv" : isp == "custom" ? "custom" : "broadcast";
        options["venue"] = field(settings, "venueId");
        options["qualityPreset"] = preset == "low" ? "basic" : preset == "medium" ? "medium" : "high";
        options["targetFps"] = field(q, "maxFps");
        options["rayTracing"] = field(q, "rayTracing").asBool() ? (preset == "ultra" ? "full" : "balanced") :
            field(q, "simulatedRayTracing").asBool() ? "simulated" : "off";
        options["shadowQuality"] = !field(q, "shadows").asBool() ? "off" : preset == "medium" ? "standard" : "fine";
        options["msaa"] = !field(q, "msaa").asBool() ? "off" : preset == "medium" ? "2" : "4";
        options["plateMaterial"] = plate == "green" ? 2 : plate == "amber" ? 3 : plate == "matte" ? 1 : 0;
        options["cncMaterial"] = cnc == "raw" ? 1 : 0;
        options["bloom"] = !industrial && field(q, "bloom").asBool();
        p.applyJson(options, hardwareRt);
    };
    configure(primary, preview ? aux : main, preview);
    configure(sensor, aux, true);
    const auto &cfg = field(settings, "industrial");
    sensorWidth = std::clamp(field(cfg, "width").asInt(1440), 64, 1440) & ~1u;
    sensorHeight = std::clamp(field(cfg, "height").asInt(1080), 64, 1080) & ~1u;
    sensorFps = field(cfg, "enabled").asBool() ? std::clamp(field(cfg, "targetFps").asInt(60), 1, 120) : 0;
}
} // namespace render
