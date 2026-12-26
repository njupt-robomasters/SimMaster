#include "options.hpp"
#include "render_settings.hpp"
#include <algorithm>
#include <cmath>
#include <fstream>
#include <sstream>

namespace fs = std::filesystem;

namespace simrender {

namespace {

std::string readFileUtf8(const fs::path &p) {
    std::ifstream in(p, std::ios::binary);
    if (!in) return {};
    std::ostringstream ss;
    ss << in.rdbuf();
    return ss.str();
}

using I18nMap = std::map<std::string, std::string>;

I18nMap loadI18nDict(const fs::path &path) {
    I18nMap dict;
    std::error_code ec;
    if (path.empty() || !fs::is_regular_file(path, ec)) return dict;
    try {
        const auto root = json::parse(readFileUtf8(path));
        if (root.isObject()) {
            for (const auto &[k, v] : root.asObject()) {
                if (v.isString()) dict[k] = v.asString();
            }
        }
    } catch (...) {
    }
    return dict;
}

std::string lookupText(const I18nMap &dict, const std::string &key, const std::string &fallback) {
    if (!key.empty()) {
        if (auto it = dict.find(key); it != dict.end() && !it->second.empty()) return it->second;
    }
    return fallback;
}

std::pair<std::string, std::string> resolveTextPair(const json::Value &v, const char *keyField,
                                                    const I18nMap &zh, const I18nMap &en,
                                                    const std::string &fallback = "") {
    const std::string key = v.find(keyField) ? v.find(keyField)->asString() : "";
    std::string cnVal = lookupText(zh, key, fallback);
    std::string enVal = lookupText(en, key, fallback.empty() ? cnVal : fallback);
    if (cnVal.empty()) cnVal = enVal;
    if (enVal.empty()) enVal = cnVal;
    return {cnVal, enVal};
}

ChoiceMeta parseChoice(const json::Value &v, const I18nMap &zh, const I18nMap &en) {
    ChoiceMeta c;
    c.value = v.find("value") ? v.find("value")->asString()
            : v.find("id")    ? v.find("id")->asString()
                              : "";
    std::tie(c.cn, c.en) = resolveTextPair(v, "labelKey", zh, en, c.value);
    if (auto *n = v.find("numeric")) c.numeric = n->asInt();
    if (auto *w = v.find("width")) c.width = static_cast<unsigned>(w->asInt());
    if (auto *h = v.find("height")) c.height = static_cast<unsigned>(h->asInt());
    if (auto *r = v.find("requiresHwRt")) c.requiresHwRt = r->asBool();
    if (auto *e = v.find("enabled")) c.enabled = e->asBool(true);
    return c;
}

OptionMeta parseOption(const json::Value &v, const I18nMap &zh, const I18nMap &en) {
    OptionMeta m;
    if (auto *k = v.find("key")) m.key = k->asString();
    std::tie(m.cn, m.en) = resolveTextPair(v, "labelKey", zh, en, m.key);
    if (auto *s = v.find("type")) m.type = s->asString();
    std::tie(m.tooltipCn, m.tooltipEn) = resolveTextPair(v, "tooltipKey", zh, en);
    std::tie(m.disabledLabelCn, m.disabledLabelEn) =
        resolveTextPair(v, "disabledLabelKey", zh, en);
    std::tie(m.hwRtLabelCn, m.hwRtLabelEn) =
        resolveTextPair(v, "hwRtLabelKey", zh, en);
    if (auto *x = v.find("min")) m.minVal = x->asDouble();
    if (auto *x = v.find("max")) m.maxVal = x->asDouble();
    if (auto *x = v.find("step")) m.stepVal = x->asDouble();
    if (auto *ch = v.find("choices")) {
        for (const auto &item : ch->asArray()) m.choices.push_back(parseChoice(item, zh, en));
    }
    return m;
}

} // namespace

const OptionMeta *RenderOptionsSchema::findOption(const std::string &key) const {
    if (auto it = topLevel.find(key); it != topLevel.end()) return &it->second;
    for (const auto &[_, sec] : detailSections) {
        for (const auto &grp : sec.groups) {
            for (const auto &item : grp.items) {
                if (item.key == key) return &item;
            }
        }
    }
    return nullptr;
}

const char *RenderOptionsSchema::text(const char *key, bool chinese) const {
    if (!chinese) {
        auto it = englishText.find(key);
        if (it != englishText.end()) return it->second.c_str();
    }
    auto it = chineseText.find(key);
    return it != chineseText.end() ? it->second.c_str() : key;
}

RenderOptionsSchema RenderOptionsSchema::loadOrDefault(const fs::path &assetsDir) {
    RenderOptionsSchema out;
    // Populate resilient baseline defaults first.
    out.arenas = {
        {"rmuc2027_7v7", "RMUC 2027 7V7", "RMUC 2027 7V7", 0, 0, 0, false, true},
        {"rmul2027_3v3", "RMUL 2027 3V3", "RMUL 2027 3V3", 0, 0, 0, false, true},
        {"rmul2027_1v1", "RMUL 2027 1V1", "RMUL 2027 1V1", 0, 0, 0, false, true},
        {"lab_flat", "Flat Arena", "Flat Arena", 0, 0, 0, false, true},
    };
    out.venues = {
        {"default_studio", "Stadium", "Stadium", 0, 0, 0, false, true},
        {"none", "Field only", "Field only", 0, 0, 0, false, true},
    };
    out.props.tabs = {{"Base", "Base"}, {"Dart Station", "Dart Station"}, {"Power Rune", "Power Rune"}, {"Outpost", "Outpost"}, {"Tech Core", "Tech Core"}};
    out.props.energySpecsCn = {"Small", "Large"};
    out.props.energyBladeStates = {"Off", "Small", "Large", "Hit", "Active"};
    out.props.energyCenterStates = {"Off", "On"};
    out.props.motionStates = {"Stopped", "CW", "CCW"};
    out.props.outpostColors = {"Red", "Blue"};
    out.props.coreDifficulties = {"1", "2", "3", "4"};
    out.props.coreLightGroups = {"Column", "Strip", "Scale"};
    out.props.coreScaleModes = {"Solid", "Chasing", "Target"};

    std::error_code ec;
    const fs::path i18nDir = assetsDir / "i18n";
    const auto &zhDict = out.chineseText = loadI18nDict(i18nDir / "zh-CN.json");
    const auto &enDict = out.englishText = loadI18nDict(i18nDir / "en-US.json");

    try {
        const auto root = json::parse(kRenderSettings);
        if (auto *ver = root.find("schemaVersion")) out.schemaVersion = ver->asInt(2);

        const fs::path manifestPath = assetsDir / "arenas" / "manifest.json";
        json::Value manifestRoot;
        bool hasManifest = false;
        if (fs::is_regular_file(manifestPath, ec)) {
            try {
                manifestRoot = json::parse(readFileUtf8(manifestPath));
                hasManifest = manifestRoot.isObject();
            } catch (const std::exception &ex) {
                logMsg(LogLevel::Warn, "Invalid arena manifest: ", ex.what());
            }
        }
        const json::Value &arenaSrc = (hasManifest && manifestRoot.find("arenas")) ? manifestRoot : root;
        const json::Value &venueSrc = (hasManifest && manifestRoot.find("venues")) ? manifestRoot : root;

        if (auto *arenas = arenaSrc.find("arenas"); arenas && arenas->isArray() && !arenas->asArray().empty()) {
            out.arenas.clear();
            for (const auto &a : arenas->asArray()) out.arenas.push_back(parseChoice(a, zhDict, enDict));
        }
        if (auto *venues = venueSrc.find("venues"); venues && venues->isArray() && !venues->asArray().empty()) {
            out.venues.clear();
            for (const auto &v : venues->asArray()) out.venues.push_back(parseChoice(v, zhDict, enDict));
        }
        if (auto *top = root.find("topLevel"); top && top->isArray()) {
            for (const auto &item : top->asArray()) {
                auto opt = parseOption(item, zhDict, enDict);
                if (!opt.key.empty()) out.topLevel[opt.key] = std::move(opt);
            }
        }
        if (auto *secs = root.find("detailSections"); secs && secs->isArray()) {
            for (const auto &s : secs->asArray()) {
                DetailSectionMeta sec;
                sec.id = s.find("id") ? s.find("id")->asString() : "";
                std::tie(sec.cn, sec.en) = resolveTextPair(s, "labelKey", zhDict, enDict, sec.id);
                if (auto *groups = s.find("groups"); groups && groups->isArray()) {
                    for (const auto &g : groups->asArray()) {
                        OptionGroupMeta grp;
                        grp.id = g.find("id") ? g.find("id")->asString() : "";
                        std::tie(grp.cn, grp.en) = resolveTextPair(g, "labelKey", zhDict, enDict, "");
                        if (auto *items = g.find("items"); items && items->isArray()) {
                            for (const auto &it : items->asArray()) grp.items.push_back(parseOption(it, zhDict, enDict));
                        }
                        sec.groups.push_back(std::move(grp));
                    }
                }
                if (!sec.id.empty()) out.detailSections[sec.id] = std::move(sec);
            }
        }
        if (auto *props = root.find("props"); props && props->isObject()) {
            if (auto *tabs = props->find("tabs"); tabs && tabs->isArray() && tabs->asArray().size() == 5) {
                out.props.tabs.clear();
                for (const auto &t : tabs->asArray()) {
                    out.props.tabs.push_back(resolveTextPair(t, "labelKey", zhDict, enDict));
                }
            }
            auto readKeys = [&](const char *field, std::vector<std::string> &dst) {
                if (auto *arr = props->find(field); arr && arr->isArray() && !arr->asArray().empty()) {
                    dst.clear();
                    for (const auto &key : arr->asArray()) dst.push_back(key.asString());
                }
            };
            if (auto *specs = props->find("energySpecs"); specs && specs->isArray() && specs->asArray().size() == 2) {
                out.props.energySpecsCn.clear();
                for (const auto &sp : specs->asArray()) {
                    out.props.energySpecsCn.push_back(sp.find("labelKey") ? sp.find("labelKey")->asString() : "Power Rune");
                }
            }
            readKeys("energyBladeStateKeys", out.props.energyBladeStates);
            readKeys("energyCenterStateKeys", out.props.energyCenterStates);
            readKeys("motionStateKeys", out.props.motionStates);
            readKeys("outpostColorKeys", out.props.outpostColors);
            readKeys("coreDifficultyKeys", out.props.coreDifficulties);
            readKeys("coreLightGroupKeys", out.props.coreLightGroups);
            readKeys("coreScaleModeKeys", out.props.coreScaleModes);
        }
        logMsg(LogLevel::Info, "Loaded embedded render schema v", out.schemaVersion,
               " (zh=", zhDict.size(), ", en=", enDict.size(), ")");
    } catch (const std::exception &ex) {
        logMsg(LogLevel::Error, "Failed to parse embedded render schema: ", ex.what());
    }
    return out;
}

json::Value PanelState::toJson(bool hwRtSupported) const {
    static constexpr const char *kQual[] = {"basic", "medium", "high", "custom"};
    static constexpr const char *kRt[] = {"off", "simulated", "balanced", "full", "custom"};
    static constexpr const char *kImg[] = {"broadcast", "fpv", "hikvision", "custom"};
    const int rtIdx = rayCustom ? 4 : std::clamp(rt, 0, 3);

    json::Object o;
    o["language"] = useChinese ? "zh-CN" : "en-US";
    o["device"] = device;
    o["targetFps"] = (targetFps == 0 || (targetFps >= 24 && targetFps <= 360)) ? targetFps : 60;
    o["vsync"] = vsync;
    o["venue"] = venue == 0 ? "default_studio" : "none";
    o["plateMaterial"] = plateMaterial;
    o["cncMaterial"] = cncMaterial;
    o["qualityPreset"] = kQual[std::clamp(tier - 1, 0, 3)];
    o["material"] = quality.pbr ? "pbr" : "basic";
    o["msaa"] = quality.samples == 8 ? "8"
              : quality.samples == 4 ? "4"
              : quality.samples == 2 ? "2"
                                     : "off";
    o["msaaSampleMask"] = static_cast<int>(limits.hdr & 15u);
    o["msaaBasicMask"] = static_cast<int>(limits.basic & 15u);
    o["edgeSmoothing"] = quality.edge;
    o["shadowQuality"] = quality.shadow == 0 ? "off" : quality.shadow == 1 ? "standard" : "fine";
    o["anisotropy"] = std::to_string(quality.filter);
    o["ambientOcclusion"] = quality.ao;
    o["rayTracing"] = kRt[rtIdx];
    o["hwRtSupported"] = hwRtSupported;
    o["hwRtActive"] = rt >= 2;
    o["rtShadowSamples"] = rays.shadow;
    o["rtAoSamples"] = rays.ao;
    o["rtReflectionRays"] = rays.reflections;
    o["rtRoughnessCutoff"] = rays.cutoff;
    o["rtDiffuseGi"] = rays.gi;
    o["rtBounceScale"] = rays.bounce;
    o["rtLightSpill"] = rays.spill;
    o["rtDenoise"] = rays.denoise;
    o["rtHistoryBlend"] = rays.history;
    o["imagingPreset"] = kImg[std::clamp(preset, 0, 3)];
    o["autoExposure"] = imaging.automatic;
    o["exposureEv"] = imaging.ev;
    o["exposureMs"] = exposureMs;
    o["delayMs"] = delayMs;
    o["gainDb"] = imaging.gainDb;
    o["gamma"] = imaging.gamma;
    o["contrast"] = imaging.contrast;
    o["saturation"] = imaging.saturation;
    o["temperature"] = imaging.temperature;
    o["tint"] = imaging.tint;
    o["bloom"] = imaging.bloom;
    o["bloomStrength"] = imaging.strength;
    o["bloomThreshold"] = imaging.threshold;
    o["whiteCore"] = imaging.white;
    o["whiteCoreStrength"] = imaging.core;
    o["fovDeg"] = fovDeg;
    o["view"] = view;
    return json::Value(std::move(o));
}

void PanelState::applyJson(const json::Value &obj, bool hwRtSupported) {
    if (!obj.isObject()) return;
    if (auto *v = obj.find("language")) useChinese = v->asString() == "zh-CN";
    if (auto *v = obj.find("device")) device = std::max(0, v->asInt(device));
    if (auto *v = obj.find("targetFps")) {
        const int raw = v->isString() ? std::atoi(v->asString().c_str()) : v->asInt(targetFps);
        // Render-3.4 / UI-1.7: Official 3-tier FPS (30 / 60 / 120) with smooth legacy migration.
        targetFps = (raw <= 0) ? 60 : (raw <= 45) ? 30 : (raw <= 90) ? 60 : 120;
        if (!obj.find("paceFps")) paceFps = 0;
    }
    if (auto *v = obj.find("paceFps")) {
        const int raw = v->asInt(0);
        paceFps = raw >= 24 ? std::clamp(raw, 24, 360) : 0;
    }
    if (auto *v = obj.find("vsync")) vsync = v->asBool(vsync);
    if (auto *v = obj.find("venue")) venue = (v->asString() == "none") ? 1 : 0;
    if (auto *v = obj.find("plateMaterial")) plateMaterial = std::clamp(v->asInt(), 0, 3);
    if (auto *v = obj.find("cncMaterial")) cncMaterial = std::clamp(v->asInt(), 0, 1);
    if (auto *v = obj.find("view")) view = std::clamp(v->asInt(view), 1, 7);

    // Quality preset first, then fine overrides.
    if (auto *v = obj.find("qualityPreset")) {
        const auto s = v->asString();
        if (s == "basic") { tier = 1; quality = Quality::preset(1); }
        else if (s == "medium") { tier = 2; quality = Quality::preset(2); }
        else if (s == "high") { tier = 3; quality = Quality::preset(3); }
        else if (s == "custom") { tier = 4; }
    }
    if (auto *v = obj.find("material")) quality.pbr = (v->asString() != "basic");
    if (auto *v = obj.find("msaa")) {
        const auto s = v->asString();
        if (s == "8" || s == "msaa8") quality.samples = 8u;
        else if (s == "4" || s == "msaa4" || s == "ssaa150" || s == "1.5x") quality.samples = 4u;
        else if (s == "2" || s == "msaa2" || s == "ssaa125" || s == "1.25x") quality.samples = 2u;
        else if (s == "off" || s == "1" || s == "none") quality.samples = 1u;
        else quality.samples = 2u;
    }
    if (auto *v = obj.find("edgeSmoothing")) quality.edge = v->asBool(quality.edge);
    if (auto *v = obj.find("shadowQuality")) {
        const auto s = v->asString();
        quality.shadow = (s == "off") ? 0 : (s == "standard") ? 1 : 2;
    }
    if (auto *v = obj.find("anisotropy")) {
        const int af = v->isString() ? std::atoi(v->asString().c_str()) : v->asInt(8);
        quality.filter = (af >= 16) ? 16u : (af >= 8) ? 8u : (af >= 4) ? 4u : (af >= 2) ? 2u : 1u;
    }
    if (auto *v = obj.find("ambientOcclusion")) quality.ao = v->asBool(quality.ao);

    // Ray tracing preset first (NO performance mode!), then fine overrides.
    if (auto *v = obj.find("rayTracing")) {
        const auto s = v->asString();
        if (s == "off") { requestedRt = 0; rayCustom = false; rays = RaySettings::preset(0); }
        else if (s == "simulated") { requestedRt = 1; rayCustom = false; rays = RaySettings::preset(1); }
        else if (s == "balanced") { requestedRt = 2; rayCustom = false; rays = RaySettings::preset(2); }
        else if (s == "full") { requestedRt = 3; rayCustom = false; rays = RaySettings::preset(3); }
        else if (s == "custom") { rayCustom = true; if (requestedRt < 2) requestedRt = 2; }
    }
    auto finiteClamp = [](const json::Value *val, float fallback, float lo, float hi) -> float {
        if (!val) return fallback;
        const double d = val->asDouble(fallback);
        return std::isfinite(d) ? std::clamp(static_cast<float>(d), lo, hi) : fallback;
    };
    if (auto *v = obj.find("rtShadowSamples")) rays.shadow = std::clamp(v->asInt(rays.shadow), 1, 8);
    if (auto *v = obj.find("rtAoSamples")) rays.ao = std::clamp(v->asInt(rays.ao), 0, 4);
    if (auto *v = obj.find("rtReflectionRays")) rays.reflections = std::clamp(v->asInt(rays.reflections), 0, 4);
    if (auto *v = obj.find("rtRoughnessCutoff")) rays.cutoff = finiteClamp(v, rays.cutoff, 0.f, 1.f);
    if (auto *v = obj.find("rtDiffuseGi")) rays.gi = v->asBool(rays.gi);
    if (auto *v = obj.find("rtBounceScale")) rays.bounce = finiteClamp(v, rays.bounce, 0.f, 3.f);
    if (auto *v = obj.find("rtLightSpill")) rays.spill = finiteClamp(v, rays.spill, 0.f, 3.f);
    if (auto *v = obj.find("rtDenoise")) rays.denoise = v->asBool(rays.denoise);
    if (auto *v = obj.find("rtHistoryBlend")) rays.history = finiteClamp(v, rays.history, 0.f, .97f);

    // Imaging preset first (including preset default FOV), then fine overrides.
    if (auto *v = obj.find("imagingPreset")) {
        const auto s = v->asString();
        if (s == "broadcast") { preset = 0; imaging = Imaging::preset(0); exposureMs = 2.f; fovDeg = imaging.fovDeg; }
        else if (s == "fpv") { preset = 1; imaging = Imaging::preset(1); exposureMs = 2.f; fovDeg = imaging.fovDeg; }
        else if (s == "hikvision") { preset = 2; imaging = Imaging::preset(2); exposureMs = 2.f; fovDeg = imaging.fovDeg; }
        else if (s == "custom") { preset = 3; }
        if (preset != 3) delayMs = 0;
    }
    if (auto *v = obj.find("delayMs")) delayMs = (std::clamp(v->asInt(delayMs), 0, 250) + 5) / 10 * 10;
    if (auto *v = obj.find("fovDeg")) {
        fovDeg = finiteClamp(v, fovDeg, 45.f, 105.f);
        imaging.fovDeg = fovDeg;
    }
    if (auto *v = obj.find("autoExposure")) imaging.automatic = v->asBool(imaging.automatic);
    if (preset == 2) imaging.automatic = false;
    if (auto *v = obj.find("gainDb")) imaging.gainDb = finiteClamp(v, imaging.gainDb, 0.f, 24.f);
    if (auto *v = obj.find("exposureEv")) imaging.ev = finiteClamp(v, imaging.ev, -3.f, 3.f);
    if (auto *v = obj.find("exposureMs")) exposureMs = finiteClamp(v, exposureMs, .1f, 30.f);
    if (auto *v = obj.find("gamma")) imaging.gamma = finiteClamp(v, imaging.gamma, .65f, 1.5f);
    if (auto *v = obj.find("contrast")) imaging.contrast = finiteClamp(v, imaging.contrast, .5f, 1.6f);
    if (auto *v = obj.find("saturation")) imaging.saturation = finiteClamp(v, imaging.saturation, 0.f, 2.f);
    if (auto *v = obj.find("temperature")) imaging.temperature = finiteClamp(v, imaging.temperature, -.3f, .3f);
    if (auto *v = obj.find("tint")) imaging.tint = finiteClamp(v, imaging.tint, -.2f, .2f);
    if (auto *v = obj.find("bloom")) imaging.bloom = v->asBool(imaging.bloom);
    if (auto *v = obj.find("bloomStrength")) imaging.strength = finiteClamp(v, imaging.strength, 0.f, .45f);
    if (auto *v = obj.find("bloomThreshold")) imaging.threshold = finiteClamp(v, imaging.threshold, .1f, 4.f);
    if (auto *v = obj.find("whiteCore")) imaging.white = v->asBool(imaging.white);
    if (auto *v = obj.find("whiteCoreStrength")) imaging.core = finiteClamp(v, imaging.core, 0.f, .08f);

    apply(hwRtSupported);
}

ReadOnlyHostSettings readHostSettingsReadOnly(const fs::path &configDir, const fs::path &exeDir) {
    ReadOnlyHostSettings res;
    std::vector<fs::path> candidates;
    if (!configDir.empty()) {
        candidates.push_back(configDir / "settings.json");
    } else {
        candidates.push_back(exeDir / "settings.json");
        if (exeDir.has_parent_path()) {
            candidates.push_back(exeDir.parent_path() / "settings.json");
            if (exeDir.parent_path().has_parent_path()) {
                candidates.push_back(exeDir.parent_path().parent_path() / "settings.json");
            }
        }
    }

    std::error_code ec;
    for (const auto &p : candidates) {
        if (!fs::is_regular_file(p, ec)) continue;
        try {
            const auto root = json::parse(readFileUtf8(p));
            res.found = true;
            if (auto *lvl = root.find("LogLevel"); lvl && lvl->isString())
                parseLogLevel(lvl->asString(), res.logLevel);
            else if (auto *lvl2 = root.find("logLevel"); lvl2 && lvl2->isString())
                parseLogLevel(lvl2->asString(), res.logLevel);

            auto parseCap = [](int v) { return v <= 0 ? 0 : std::clamp(v, 10, 65536); };
            bool sizeLimitEnabled = true;
            if (auto *se = root.find("LogSizeLimitEnabled")) sizeLimitEnabled = se->asBool(true);
            else if (auto *se2 = root.find("logSizeLimitEnabled")) sizeLimitEnabled = se2->asBool(true);

            if (auto *mb = root.find("LogMaxTotalMb")) res.logMaxTotalMb = parseCap(mb->asInt(100));
            else if (auto *mb2 = root.find("logMaxTotalMb")) res.logMaxTotalMb = parseCap(mb2->asInt(100));
            if (!sizeLimitEnabled) res.logMaxTotalMb = 0;

            bool retentionEnabled = false;
            if (auto *re = root.find("LogRetentionLimitEnabled")) retentionEnabled = re->asBool(false);
            else if (auto *re2 = root.find("logRetentionLimitEnabled")) retentionEnabled = re2->asBool(false);
            int days = 7;
            if (auto *rd = root.find("LogRetentionDays")) days = std::clamp(rd->asInt(7), 1, 3650);
            else if (auto *rd2 = root.find("logRetentionDays")) days = std::clamp(rd2->asInt(7), 1, 3650);
            res.logRetentionDays = retentionEnabled ? days : 0;

            if (auto *rs = root.find("Render"); rs && rs->isObject()) {
                res.hasRenderSettings = true;
                res.renderSettings = *rs;
            } else if (auto *rs2 = root.find("render"); rs2 && rs2->isObject()) {
                res.hasRenderSettings = true;
                res.renderSettings = *rs2;
            }
            return res;
        } catch (...) {
            return res;
        }
    }
    return res;
}

fs::path findAssetsRoot(const fs::path &exeDir) {
    std::error_code ec;
    auto isValidAssets = [&](const fs::path &candidate) {
        return fs::is_regular_file(candidate / "i18n" / "zh-CN.json", ec) ||
               fs::is_regular_file(candidate / "arenas" / "manifest.json", ec);
    };
    const auto cwd = fs::current_path(ec);
    if (!cwd.empty()) {
        if (isValidAssets(cwd / "assets-native")) return cwd / "assets-native";
        if (isValidAssets(cwd / "assets")) return cwd / "assets";
    }
    for (auto dir = exeDir; !dir.empty(); dir = dir.parent_path()) {
        if (isValidAssets(dir / "assets-native")) return dir / "assets-native";
        if (isValidAssets(dir / "assets")) return dir / "assets";
        if (dir == dir.root_path()) break;
    }
    const auto cwdAssets = cwd / "assets";
    if (fs::is_directory(cwdAssets, ec)) return cwdAssets;
    return exeDir / "assets";
}

} // namespace simrender
