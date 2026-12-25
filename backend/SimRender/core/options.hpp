#pragma once
#include "json.hpp"
#include "logger.hpp"
#include "quality.hpp"
#include <filesystem>
#include <map>
#include <string>
#include <vector>

namespace simrender {

struct ChoiceMeta {
    std::string value;
    std::string cn;
    std::string en;
    int numeric = 0;
    unsigned width = 0, height = 0;
    bool requiresHwRt = false;
    bool enabled = true;
};

struct OptionMeta {
    std::string key;
    std::string cn;
    std::string en;
    std::string type;
    std::string tooltipCn;
    std::string tooltipEn;
    std::string disabledLabelCn;
    std::string disabledLabelEn;
    std::string hwRtLabelCn;
    std::string hwRtLabelEn;
    double minVal = 0.0;
    double maxVal = 1.0;
    double stepVal = 0.01;
    std::vector<ChoiceMeta> choices;

    const char *label(bool cnMode) const { return (cnMode && !cn.empty()) ? cn.c_str() : en.c_str(); }
    const char *tooltip(bool cnMode) const { return (cnMode && !tooltipCn.empty()) ? tooltipCn.c_str() : tooltipEn.c_str(); }
};

struct OptionGroupMeta {
    std::string id;
    std::string cn;
    std::string en;
    std::vector<OptionMeta> items;
    const char *label(bool cnMode) const { return (cnMode && !cn.empty()) ? cn.c_str() : en.c_str(); }
};

struct DetailSectionMeta {
    std::string id;
    std::string cn;
    std::string en;
    std::vector<OptionGroupMeta> groups;
    const char *label(bool cnMode) const { return (cnMode && !cn.empty()) ? cn.c_str() : en.c_str(); }
};

struct PropsSchemaMeta {
    std::vector<std::pair<std::string, std::string>> tabs;
    std::vector<std::string> energySpecsCn;
    std::vector<std::string> energyBladeStates;
    std::vector<std::string> energyCenterStates;
    std::vector<std::string> motionStates;
    std::vector<std::string> outpostColors;
    std::vector<std::string> coreDifficulties;
    std::vector<std::string> coreLightGroups;
    std::vector<std::string> coreScaleModes;
};

struct RenderOptionsSchema {
    std::map<std::string, std::string> chineseText, englishText;
    const char *text(const char *key, bool chinese) const;
    int schemaVersion = 1;
    std::vector<ChoiceMeta> arenas;
    std::vector<ChoiceMeta> venues;
    std::map<std::string, OptionMeta> topLevel;
    std::map<std::string, DetailSectionMeta> detailSections;
    PropsSchemaMeta props;

    const OptionMeta *findOption(const std::string &key) const;
    static RenderOptionsSchema loadOrDefault(const std::filesystem::path &assetsDir);
};

// Runtime render state shared between standalone ImGui panel, settings.json reader, and JSON-RPC.
struct PanelState {
    bool useChinese = true;
    int tier = 2;        // 1=basic, 2=medium, 3=high, 4=custom
    int rt = 0;          // effective: 0=off, 1=simulated, 2=balanced, 3=full
    int requestedRt = 2; // requested: 0=off, 1=simulated, 2=balanced, 3=full
    bool rayCustom = false;
    int camera = 1;
    int view = 1;
    int arena = 0;
    int venue = 0;
    int plateMaterial = 0, cncMaterial = 0;
    int preset = 0;      // 0=broadcast, 1=fpv, 2=hikvision, 3=custom
    int device = 0;
    int targetFps = 60;
    int paceFps = 0;
    int delayMs = 0;
    float exposureMs = 2.f;
    float fovDeg = 68.f;
    bool vsync = false;
    bool details = false;
    bool rayDetails = false;
    bool imageDetails = false;
    bool locate = false;
    int hint = 0;
    Quality quality;
    QualityLimits limits;
    RaySettings rays;
    Imaging imaging;

    int effectiveHostedFps() const {
        const int cap = (vsync && paceFps >= 24) ? std::min(targetFps, paceFps) : targetFps;
        return cap > 0 ? cap : 60;
    }

    void apply(bool hwRtSupported) {
        rt = !quality.pbr ? 0 : (requestedRt >= 2 && !hwRtSupported) ? 1 : requestedRt;
        if (view == 7 && rt < 2) view = 1;
    }

    json::Value toJson(bool hwRtSupported) const;
    void applyJson(const json::Value &obj, bool hwRtSupported);
};

struct ReadOnlyHostSettings {
    bool found = false;
    LogLevel logLevel = LogLevel::Info;
    int logMaxTotalMb = 100;
    int logRetentionDays = 0;
    bool hasRenderSettings = false;
    json::Value renderSettings;
};

// Searches upward (or inside configDir) for top-level settings.json in READ-ONLY mode. Never creates it.
ReadOnlyHostSettings readHostSettingsReadOnly(const std::filesystem::path &configDir,
                                              const std::filesystem::path &exeDir);

// Locates assets/ from the executable directory, its parent, or the repository root.
std::filesystem::path findAssetsRoot(const std::filesystem::path &exeDir);

} // namespace simrender
