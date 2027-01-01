#include "panel_options.hpp"
#include <algorithm>
#include <cmath>
#include <type_traits>

namespace render {
namespace {

// Devices are free-form names. Only schema choices carry a capability mask.
template<class Item>
bool drawCombo(const char *id, int &index, const std::vector<Item> &items, bool useChinese,
               unsigned mask = ~0u, const char *overrideName = nullptr) {
    auto label = [&](int i) {
        if constexpr (std::is_same_v<Item, ChoiceMeta>)
            return useChinese ? items[i].cn.c_str() : items[i].en.c_str();
        else
            return items[i].c_str();
    };
    bool picked = false;
    ImGui::PushID(id);
    const char *preview = overrideName;
    if (!preview) preview = index >= 0 && index < int(items.size()) ? label(index) : "";
    if (ImGui::BeginCombo("##value", preview)) {
        for (int i = 0; i < int(items.size()); ++i) {
            if constexpr (std::is_same_v<Item, ChoiceMeta>)
                ImGui::BeginDisabled(!items[i].enabled || (mask & (1u << i)) == 0);
            ImGui::PushID(i);
            if (ImGui::Selectable(label(i), index == i)) {
                index = i;
                picked = true;
            }
            if (index == i) ImGui::SetItemDefaultFocus();
            ImGui::PopID();
            if constexpr (std::is_same_v<Item, ChoiceMeta>) ImGui::EndDisabled();
        }
        ImGui::EndCombo();
    }
    ImGui::PopID();
    return picked;
}

// Keep details flat and immediately below the corresponding preset.
bool beginDetails(const char *title, bool &open) {
    ImGui::SetNextItemOpen(open, ImGuiCond_Always);
    open = ImGui::TreeNodeEx(title, ImGuiTreeNodeFlags_NoTreePushOnOpen | ImGuiTreeNodeFlags_SpanAvailWidth);
    if (!open) return false;
    ImGui::PushStyleColor(ImGuiCol_ChildBg, ImVec4(.035f, .064f, .087f, .95f));
    ImGui::BeginChild(title, ImVec2(0, 0),
                      ImGuiChildFlags_Borders | ImGuiChildFlags_AutoResizeY | ImGuiChildFlags_AlwaysAutoResize);
    return true;
}

void endDetails() {
    ImGui::EndChild();
    ImGui::PopStyleColor();
}

} // namespace

void alignPanelField(float scale) {
    const float used = ImGui::GetItemRectMax().x - ImGui::GetWindowPos().x;
    const float baseCol = 168.f * scale;
    ImGui::SameLine(std::max(baseCol, used + 10.f * scale));
    ImGui::SetNextItemWidth(-1);
}

const char *PanelOptions::optLabel(const char *key, const char *fallbackCn, const char *fallbackEn) const {
    if (auto *m = schema.findOption(key)) return m->label(useChinese);
    return useChinese ? fallbackCn : fallbackEn;
}

const char *PanelOptions::optTooltip(const char *key, const char *fallbackCn) const {
    if (auto *m = schema.findOption(key)) {
        const char *t = m->tooltip(useChinese);
        if (t && t[0]) return t;
    }
    return fallbackCn;
}

void PanelOptions::hint(const char *description, int preview) const {
    if (!description || !description[0]) return;
    ImGui::SameLine(0, 5.f * scale);
    ImGui::TextColored(ImVec4(.48f, .8f, 1.f, 1.f), "(?)");
    if ((preview && preview == hintPreview) ||
        ImGui::IsItemHovered(ImGuiHoveredFlags_AllowWhenDisabled | ImGuiHoveredFlags_DelayShort)) {
        ImGui::SetNextWindowPos({std::max(0.f, std::min(pos.x + size.x + 12.f * scale, w - 334.f * scale)),
                                 std::min(ImGui::GetItemRectMin().y, h - 90.f * scale)});
        ImGui::BeginTooltip();
        ImGui::PushTextWrapPos(310.f * scale);
        ImGui::TextUnformatted(description);
        ImGui::PopTextWrapPos();
        ImGui::EndTooltip();
    }
}

void PanelOptions::fieldRow(const char *title, const char *description, int preview) const {
    ImGui::AlignTextToFramePadding();
    ImGui::TextUnformatted(title);
    if (description) hint(description, preview);
    alignPanelField(scale);
}

bool PanelOptions::comboChoices(const char *id, const char *title, int &index, const std::vector<ChoiceMeta> &items,
                               const char *description, int preview, unsigned mask, const char *overrideName) const {
    fieldRow(title, description, preview);
    return drawCombo(id, index, items, useChinese, mask, overrideName);
}

template<class T>
bool PanelOptions::control(const char *key, const char *fallbackCn, const char *fallbackEn, T &value,
                           T minimum, T maximum, const char *fallbackTip, int preview, const char *fmt) const {
    ImGui::PushID(key);
    fieldRow(optLabel(key, fallbackCn, fallbackEn), optTooltip(key, fallbackTip), preview);
    bool edited = false;
    if constexpr (std::is_same_v<T, bool>) {
        edited = ImGui::Checkbox("##state", &value);
    } else if constexpr (std::is_same_v<T, int>) {
        edited = ImGui::SliderInt("##state", &value, minimum, maximum, fmt ? fmt : "%d", ImGuiSliderFlags_AlwaysClamp);
    } else {
        edited = ImGui::SliderFloat("##state", &value, minimum, maximum, fmt ? fmt : "%.2f", ImGuiSliderFlags_AlwaysClamp);
    }
    ImGui::PopID();
    return edited;
}

void PanelOptions::draw(PanelState &s, bool supported, const std::vector<std::string> &devices) const {
    fieldRow(optLabel("device", tr("globalTopChrome.Gpu"), "Device"));
    drawCombo("device", s.device, devices, useChinese);

    const auto *fpsOption = schema.findOption("targetFps");
    const std::vector<ChoiceMeta> fpsChoices = fpsOption
        ? fpsOption->choices
        : std::vector<ChoiceMeta>{
            {"30", "30 FPS", "30 FPS", 30},
            {"60", "60 FPS", "60 FPS", 60},
            {"120", "120 FPS", "120 FPS", 120}};
    int fpsIdx = 1;
    for (int i = 0; i < static_cast<int>(fpsChoices.size()); ++i) {
        if (fpsChoices[i].numeric == s.targetFps) { fpsIdx = i; break; }
    }
    if (comboChoices("targetFps", optLabel("targetFps", tr("globalTopChrome.FrameRate"), "FPS"), fpsIdx, fpsChoices))
        s.targetFps = fpsChoices[std::clamp(fpsIdx, 0, static_cast<int>(fpsChoices.size()) - 1)].numeric;

    fieldRow(optLabel("vsync", tr("globalTopChrome.Vsync"), "Vertical sync"));
    ImGui::Checkbox(tr("renderer.EnabledVsync"), &s.vsync);

    drawQuality(s, supported);
    s.apply(supported);
    ImGui::BeginDisabled(!s.quality.pbr);
    drawRayTracing(s, supported);
    drawImaging(s);
    ImGui::EndDisabled();
}

void PanelOptions::drawQuality(PanelState &s, bool supported) const {
    const auto *qOption = schema.findOption("qualityPreset");
    const std::vector<ChoiceMeta> qChoices = qOption
        ? qOption->choices
        : std::vector<ChoiceMeta>{
              {"basic", tr("renderModels.Clay"), "CAD"}, {"medium", tr("renderModels.Standard"), "Medium"},
              {"high", tr("renderModels.High"), "High"}, {"custom", tr("renderModels.Custom"), "Custom"}};
    int qPreset = s.tier - 1;
    if (comboChoices("qualityPreset", optLabel("qualityPreset", tr("globalTopChrome.Quality"), "Quality"), qPreset, qChoices)) {
        s.tier = qPreset + 1;
        if (qPreset < 3) s.quality = Quality::preset(s.tier);
        else s.details = true;
    }
    auto &q = s.quality;
    s.apply(supported);
    if (beginDetails(tr("render.section.qualityDetails.label"), s.details)) {
        const std::vector<ChoiceMeta> matChoices = {
            {"basic", tr("renderModels.Clay"), "Basic"}, {"pbr", tr("render.option.material.choice.pbr"), "PBR"}};
        const auto *msaaOption = schema.findOption("msaa");
        const std::vector<ChoiceMeta> msaaChoices =
            msaaOption && !msaaOption->choices.empty()
                ? msaaOption->choices
                : std::vector<ChoiceMeta>{
                      {"off", tr("common.Close"), "Off"}, {"2", "MSAA 2×", "MSAA 2x"}, {"4", "MSAA 4×", "MSAA 4x"},
                      {"8", "MSAA 8×", "MSAA 8x"}};
        const std::vector<ChoiceMeta> shadowChoices = {
            {"off", tr("common.Close"), "Off"}, {"standard", tr("globalTopChrome.Standard"), "Standard"},
            {"fine", tr("globalTopChrome.High"), "Fine"}};
        const std::vector<ChoiceMeta> afChoices = {
            {"1", tr("common.Close"), "Off"}, {"2", "2×", "2x"}, {"4", "4×", "4x"}, {"8", "8×", "8x"}, {"16", "16×", "16x"}};
        const std::vector<ChoiceMeta> switchChoices = {{"off", tr("common.Close"), "Off"}, {"on", tr("playerSettingsPanel.On"), "On"}};

        auto aaValueOf = [](const Quality &x) -> const char * {
            if (x.samples == 8) return "8";
            if (x.samples == 4) return "4";
            if (x.samples == 2) return "2";
            return "off";
        };
        auto aaIndexOf = [&](const Quality &x) -> int {
            const char *val = aaValueOf(x);
            for (int i = 0; i < int(msaaChoices.size()); ++i)
                if (msaaChoices[i].value == val) return i;
            return 0;
        };

        auto before = q;
        int material = q.pbr ? 1 : 0;
        int msaa = aaIndexOf(q);
        int edge = q.edge ? 1 : 0;
        int af = int(std::log2(std::max(1u, q.filter)));
        int ao = q.ao ? 1 : 0;

        if (comboChoices("material", optLabel("material", tr("render.option.material.label"), "Material"), material, matChoices,
                         optTooltip("material", tr("render.option.material.tooltip"))))
            q.pbr = (material != 0);
        s.apply(supported);
        const auto actual = s.limits.effective(q);
        const char *noPbr = tr("renderDetailSectionBuilder.UnavailableInClay");
        const char *rtTakeover = tr("renderDetailSectionBuilder.RtActive");

        ImGui::SeparatorText(tr("render.group.qualityDetails.edgesAndTextures.label"));
        unsigned aaMask = 0u;
        const unsigned sampleMask = s.limits.mask(q.pbr);
        for (int i = 0; i < int(msaaChoices.size()); ++i) {
            const auto &val = msaaChoices[i].value;
            bool ok = true;
            if (val == "2") ok = (sampleMask & 2u) != 0;
            else if (val == "4") ok = (sampleMask & 4u) != 0;
            else if (val == "8") ok = (sampleMask & 8u) != 0;
            if (ok) aaMask |= (1u << i);
        }
        const int actualAaIdx = aaIndexOf(actual);
        const char *actualAaLabel = useChinese ? msaaChoices[actualAaIdx].cn.c_str() : msaaChoices[actualAaIdx].en.c_str();
        if (comboChoices("msaa", optLabel("msaa", tr("render.option.msaa.label"), "Anti-aliasing"), msaa, msaaChoices,
                         optTooltip("msaa", tr("render.option.msaa.tooltip")),
                         1, aaMask, actualAaLabel)) {
            const auto &picked = msaaChoices[std::clamp(msaa, 0, int(msaaChoices.size()) - 1)].value;
            if (picked == "8") q.samples = 8u;
            else if (picked == "4") q.samples = 4u;
            else if (picked == "2") q.samples = 2u;
            else q.samples = 1u;
        }

        ImGui::BeginDisabled(!q.pbr);
        if (comboChoices("edgeSmoothing", optLabel("edgeSmoothing", tr("render.option.edgeSmoothing.label"), "SMAA"), edge, switchChoices,
                         optTooltip("edgeSmoothing", tr("render.option.edgeSmoothing.tooltip")),
                         0, ~0u, q.pbr ? nullptr : noPbr))
            q.edge = (edge != 0);
        ImGui::EndDisabled();

        ImGui::BeginDisabled(s.limits.filter == 1);
        const int afMaxIdx = int(std::log2(std::max(1u, s.limits.filter)));
        const unsigned afMask = (1u << (afMaxIdx + 1)) - 1u;
        const int actualAfIdx = std::clamp(int(std::log2(std::max(1u, actual.filter))), 0, 4);
        if (comboChoices("anisotropy", optLabel("anisotropy", tr("render.option.anisotropy.label"), "Filtering"), af, afChoices,
                         optTooltip("anisotropy", tr("render.option.anisotropy.tooltip")), 0,
                         afMask, afChoices[actualAfIdx].cn.c_str()))
            q.filter = 1u << af;
        ImGui::EndDisabled();

        ImGui::SeparatorText(tr("render.group.qualityDetails.lighting.label"));
        // Hardware RT takes over both shadows and ambient occlusion.
        const bool hwRtActive = (s.rt >= 2);
        ImGui::BeginDisabled(!q.pbr || hwRtActive);
        comboChoices("shadowQuality", optLabel("shadowQuality", tr("render.option.shadowQuality.label"), "Shadows"), q.shadow, shadowChoices,
                     optTooltip("shadowQuality", tr("render.option.shadowQuality.tooltip")), 0, ~0u,
                     !q.pbr ? noPbr : hwRtActive ? rtTakeover : nullptr);
        if (comboChoices("ambientOcclusion", optLabel("ambientOcclusion", tr("render.option.ambientOcclusion.label"), "Occlusion"),
                         ao, switchChoices,
                         optTooltip("ambientOcclusion", tr("render.option.ambientOcclusion.tooltip")), 0, ~0u,
                         !q.pbr ? noPbr : hwRtActive ? rtTakeover : nullptr))
            q.ao = (ao != 0);
        ImGui::EndDisabled();

        if (before != q) s.tier = 4;
        endDetails();
    }
}

void PanelOptions::drawRayTracing(PanelState &s, bool supported) const {
    const auto *rtOption = schema.findOption("rayTracing");
    const std::vector<ChoiceMeta> rtChoices = rtOption
        ? rtOption->choices
        : std::vector<ChoiceMeta>{
              {"off", tr("common.Close"), "Off"},
              {"balanced", tr("renderModels.BalancedRt"), "Balanced"}, {"full", tr("renderModels.FullRt"), "Full"},
              {"custom", tr("renderModels.Custom"), "Custom"}};
    int rtIndex = s.rayCustom ? 3 : s.rt == 3 ? 2 : s.rt == 2 ? 1 : 0;
    const unsigned rtMask = supported ? 15u : 1u; // off, balanced, full, custom
    if (comboChoices("rayTracing", optLabel("rayTracing", tr("globalTopChrome.RayTracing"), "Ray tracing"), rtIndex, rtChoices,
                     nullptr, 0, rtMask)) {
        s.rayCustom = (rtIndex == 3);
        if (s.rayCustom) {
            s.rayDetails = true;
            if (s.requestedRt < 2) s.requestedRt = 2;
        } else {
            s.requestedRt = rtIndex == 0 ? 0 : rtIndex + 1;
            s.rays = RaySettings::preset(s.requestedRt);
        }
    }
    s.apply(supported);

    if (beginDetails(tr("render.section.rayDetails.label"), s.rayDetails)) {
        auto &trace = s.rays;
        bool edited = false;
        ImGui::BeginDisabled(!supported || s.rt < 2);

        ImGui::SeparatorText(tr("render.group.rayDetails.shadowAndAo.label"));
        edited |= control("rtShadowSamples", tr("render.option.rtShadowSamples.label"), "Shadow rays", trace.shadow, 1, 8,
                          tr("render.option.rtShadowSamples.tooltip"), 2);
        // Zero disables ray-traced AO independently of the raster setting.
        edited |= control("rtAoSamples", tr("render.option.rtAoSamples.label"), "AO rays", trace.ao, 0, 4,
                          tr("render.option.rtAoSamples.tooltip"), 0,
                          trace.ao == 0 ? (useChinese ? tr("render.option.rtAoSamples.zeroLabel") : "0 (Off)") : "%d");

        ImGui::SeparatorText(tr("render.group.rayDetails.specular.label"));
        edited |= control("rtReflectionRays", tr("render.option.rtReflectionRays.label"), "Reflection rays", trace.reflections, 0, 4,
                          tr("render.option.rtReflectionRays.tooltip"));
        ImGui::BeginDisabled(trace.reflections == 0);
        edited |= control("rtRoughnessCutoff", tr("render.option.rtRoughnessCutoff.label"), "Roughness cutoff", trace.cutoff, 0.f, 1.f,
                          tr("render.option.rtRoughnessCutoff.tooltip"));
        ImGui::EndDisabled();

        ImGui::SeparatorText(tr("render.group.rayDetails.diffuse.label"));
        edited |= control("rtDiffuseGi", tr("render.option.rtDiffuseGi.label"), "Diffuse GI", trace.gi, false, true,
                          tr("render.option.rtDiffuseGi.tooltip"));
        ImGui::BeginDisabled(!trace.gi);
        edited |= control("rtBounceScale", tr("render.option.rtBounceScale.label"), "Indirect bounce", trace.bounce, 0.f, 3.f,
                          tr("render.option.rtBounceScale.tooltip"));
        edited |= control("rtLightSpill", tr("render.option.rtLightSpill.label"), "Light spill", trace.spill, 0.f, 3.f,
                          tr("render.option.rtLightSpill.tooltip"));
        ImGui::EndDisabled();

        ImGui::SeparatorText(tr("render.group.rayDetails.denoise.label"));
        edited |= control("rtDenoise", tr("render.option.rtDenoise.label"), "Denoiser", trace.denoise, false, true,
                          tr("render.option.rtDenoise.tooltip"));
        ImGui::BeginDisabled(!trace.denoise);
        edited |= control("rtHistoryBlend", tr("render.option.rtHistoryBlend.label"), "History blend", trace.history, 0.f, .97f,
                          tr("render.option.rtHistoryBlend.tooltip"));
        ImGui::EndDisabled();

        ImGui::EndDisabled();
        if (edited) s.rayCustom = true;
        endDetails();
    }
}

void PanelOptions::drawImaging(PanelState &s) const {
    const auto *imgOption = schema.findOption("imagingPreset");
    const std::vector<ChoiceMeta> imgChoices = imgOption
        ? imgOption->choices
        : std::vector<ChoiceMeta>{
              {"broadcast", tr("settings.Broadcast"), "Broadcast"}, {"fpv", tr("settings.RobomasterFpv"), "RoboMaster FPV"},
              {"hikvision", tr("settings.LowExposure"), "Hikvision low exposure"}, {"custom", tr("renderModels.Custom"), "Custom"}};
    if (comboChoices("imagingPreset", optLabel("imagingPreset", tr("globalTopChrome.Imaging"), "Profile"), s.preset, imgChoices)) {
        if (s.preset == 3) s.imageDetails = true;
        else {
            s.imaging = Imaging::preset(s.preset);
            s.fovDeg = s.imaging.fovDeg;
            s.exposureMs = 2.f;
            s.delayMs = 0;
        }
    }
    if (beginDetails(tr("render.section.imagingDetails.label"), s.imageDetails)) {
        auto &image = s.imaging;
        bool edited = false;

        ImGui::SeparatorText(tr("render.group.imagingDetails.lens.label"));
        if (control("fovDeg", tr("render.option.fovDeg.label"), "Field of view", s.fovDeg, 45.f, 105.f,
                    tr("render.option.fovDeg.tooltip"), 0, "%.0f°")) {
            image.fovDeg = s.fovDeg;
            edited = true;
        }

        if (control("delayMs", tr("render.option.delayMs.label"), "Simulated delay (ms)", s.delayMs, 0, 250,
                    tr("render.option.delayMs.tooltip"))) {
            s.delayMs = (s.delayMs + 5) / 10 * 10;
            edited = true;
        }
        ImGui::SeparatorText(tr("render.group.imagingDetails.exposure.label"));
        if (s.preset != 2)
            edited |= control("autoExposure", tr("render.option.autoExposure.label"), "Auto exposure", image.automatic, false, true,
                              tr("render.option.autoExposure.tooltip"), 3);
        if (image.automatic) {
            edited |= control("exposureEv", tr("render.option.exposureEv.label"), "Exposure EV", image.ev, -3.f, 3.f,
                              tr("render.option.exposureEv.tooltip"));
        } else {
            bool shutterEdited = control("exposureMs", tr("render.option.exposureMs.label"), "Exposure time (ms)", s.exposureMs, .1f, 30.f,
                                         tr("render.option.exposureMs.tooltip"));
            shutterEdited |= control("gainDb", tr("render.option.gainDb.label"), "Gain", image.gainDb, 0.f, 24.f,
                                     tr("render.option.exposureMs.tooltip"));
            if (s.preset != 2) edited |= shutterEdited;
        }

        ImGui::SeparatorText(tr("render.group.imagingDetails.color.label"));
        edited |= control("gamma", tr("render.option.gamma.label"), "Gamma", image.gamma, .65f, 1.5f,
                          tr("render.option.gamma.tooltip"));
        edited |= control("contrast", tr("render.option.contrast.label"), "Contrast", image.contrast, .5f, 1.6f,
                          tr("render.option.contrast.tooltip"));
        edited |= control("saturation", tr("render.option.saturation.label"), "Saturation", image.saturation, 0.f, 2.f,
                          tr("render.option.saturation.tooltip"));
        edited |= control("temperature", tr("render.option.temperature.label"), "Temperature", image.temperature, -.3f, .3f,
                          tr("render.option.temperature.tooltip"));
        edited |= control("tint", tr("render.option.tint.label"), "Tint", image.tint, -.2f, .2f,
                          tr("render.option.tint.tooltip"));

        ImGui::SeparatorText(tr("render.group.imagingDetails.ledGlow.label"));
        edited |= control("bloom", tr("render.option.bloom.label"), "LED bloom", image.bloom, false, true,
                          tr("render.option.bloom.tooltip"));
        ImGui::BeginDisabled(!image.bloom);
        edited |= control("bloomStrength", tr("render.option.bloomStrength.label"), "Bloom strength", image.strength, 0.f, .45f,
                          tr("render.option.bloomStrength.tooltip"));
        edited |= control("bloomThreshold", tr("render.option.bloomThreshold.label"), "Bloom threshold", image.threshold, .1f, 4.f,
                          tr("render.option.bloomThreshold.tooltip"));
        ImGui::EndDisabled();
        edited |= control("whiteCore", tr("render.option.whiteCore.label"), "White core", image.white, false, true,
                          tr("render.option.whiteCore.tooltip"));
        ImGui::BeginDisabled(!image.white);
        edited |= control("whiteCoreStrength", tr("render.option.whiteCoreStrength.label"), "Core strength", image.core, 0.f, .08f,
                          tr("render.option.whiteCoreStrength.tooltip"));
        ImGui::EndDisabled();

        if (edited) s.preset = 3;
        endDetails();
    }
}

} // namespace render
