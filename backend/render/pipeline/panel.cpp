#include "overlay.hpp"
#include <imgui.h>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <stdexcept>
#include <vector>

using namespace Diligent;

namespace {
struct Label {
    const char *cn, *en;

};

constexpr Label kViews[] = {
    {"renderer.Final", "Final"},
    {"renderer.Albedo", "Albedo"},
    {"renderer.WorldNormal", "World normal"},
    {"renderer.RoughnessMetallic", "Roughness / metallic"},
    {"renderer.Depth", "Depth"},
    {"renderer.Motion", "Motion"},
    {"renderer.RawDenoised", "Raw | denoised"}};

constexpr Label kCameras[] = {{"renderer.Overview", "Overview"}, {"renderer.Sideline", "Sideline"}, {"renderer.TopDown", "Top down"}};

} // namespace

void Overlay::applyPanelStyle(float scale) {
    auto &style = ImGui::GetStyle();
    style = ImGuiStyle{};
    style.WindowRounding = 6;
    style.FrameRounding = 3;
    style.WindowPadding = {14, 12};
    style.ItemSpacing = {8, 6};
    style.Colors[ImGuiCol_WindowBg] = {.045f, .060f, .080f, .95f};
    style.Colors[ImGuiCol_TitleBg] = style.Colors[ImGuiCol_TitleBgActive] = {.075f, .17f, .25f, 1};
    style.Colors[ImGuiCol_FrameBg] = {.11f, .17f, .23f, 1};
    style.Colors[ImGuiCol_Button] = {.12f, .28f, .40f, 1};
    style.Colors[ImGuiCol_SliderGrab] = {.26f, .76f, .92f, 1};
    style.ScaleAllSizes(scale);
}

bool Overlay::pressed(const char *name, bool active, float width) {
    if (active) ImGui::PushStyleColor(ImGuiCol_Button, ImVec4(.05f, .56f, .66f, 1));
    const bool hit = ImGui::Button(name, {width, 27.f * scale});
    if (active) ImGui::PopStyleColor();
    return hit;
}

void Overlay::alignField() {
    const float used = ImGui::GetItemRectMax().x - ImGui::GetWindowPos().x;
    const float baseCol = 168.f * scale;
    ImGui::SameLine(std::max(baseCol, used + 10.f * scale));
    ImGui::SetNextItemWidth(-1);
}

void Overlay::frame(unsigned w, unsigned h, float dt, const std::string &gpu, bool supported,
                    render::PanelState &s, float &speed, unsigned renderWidth, unsigned renderHeight,
                    unsigned windowWidth, unsigned windowHeight, const std::vector<std::string> &devices,
                    const render::platform::SystemLoad &load, PropState &props, bool hasProps) {
    const float margin = std::round(std::min(w * .01f, h * .02f));
    const float fit = std::min((w - 2 * margin) / 500.f, (h - 2 * margin) / 684.f);
    const float desired = std::clamp(w / 2000.f, .72f, 2.4f);
    const float nextScale = std::max(.60f, std::min(desired, fit));
    if (std::abs(scale - nextScale) > .0001f) {
        if (std::round(18.f * scale) != std::round(18.f * nextScale)) rebuildFonts(nextScale);
        else {
            scale = nextScale;
            applyPanelStyle(scale);
        }
    }

    const float elapsed = std::clamp(dt, .00001f, .25f);
    if (frameSeconds == 0) frameSeconds = elapsed;
    frameSeconds += (elapsed - frameSeconds) * (1.f - std::exp(-elapsed / .25f));

    auto &io = ImGui::GetIO();
    io.DisplaySize = {static_cast<float>(w), static_cast<float>(h)};
    io.DeltaTime = std::max(dt, .00001f);
    ImGui::NewFrame();

    const bool useChinese = chinese && s.useChinese;
    auto tr = [&](const char *key) { return schema_.text(key, useChinese); };
    auto optLabel = [&](const char *key, const char *fallbackCn, const char *fallbackEn) {
        if (auto *m = schema_.findOption(key)) return m->label(useChinese);
        return useChinese ? fallbackCn : fallbackEn;
    };
    auto optTooltip = [&](const char *key, const char *fallbackCn) -> const char * {
        if (auto *m = schema_.findOption(key)) {
            const char *t = m->tooltip(useChinese);
            if (t && t[0]) return t;
        }
        return fallbackCn;
    };

    auto beginPanel = [&](const char *title, float width, bool *open = nullptr) {
        ImGui::SetNextWindowSizeConstraints({width, 0}, {width, h - 2 * margin});
        ImGui::Begin(title, open,
                     ImGuiWindowFlags_NoMove | ImGuiWindowFlags_NoResize |
                         ImGuiWindowFlags_NoCollapse | ImGuiWindowFlags_AlwaysAutoResize);
    };

    ImGui::SetNextWindowPos({margin, margin});
    beginPanel(tr("renderer.Settings"), std::min(w - 2 * margin, 500.f * scale));
    const auto pos = ImGui::GetWindowPos(), size = ImGui::GetWindowSize();
    mainRect = {int(pos.x), int(pos.y), int(pos.x + size.x), int(pos.y + size.y)};

    auto hint = [&](const char *description, int preview = 0) {
        if (!description || !description[0]) return;
        ImGui::SameLine(0, 5.f * scale);
        ImGui::TextColored(ImVec4(.48f, .8f, 1.f, 1.f), "(?)");
        if ((preview && preview == s.hint) ||
            ImGui::IsItemHovered(ImGuiHoveredFlags_AllowWhenDisabled | ImGuiHoveredFlags_DelayShort)) {
            ImGui::SetNextWindowPos({std::max(0.f, std::min(pos.x + size.x + 12.f * scale, w - 334.f * scale)),
                                     std::min(ImGui::GetItemRectMin().y, h - 90.f * scale)});
            ImGui::BeginTooltip();
            ImGui::PushTextWrapPos(310.f * scale);
            ImGui::TextUnformatted(description);
            ImGui::PopTextWrapPos();
            ImGui::EndTooltip();
        }
    };

    // Flattened single-column label alignment (ZERO secondary sub-indentation!)
    auto fieldRow = [&](const char *title, const char *description = nullptr, int preview = 0) {
        ImGui::AlignTextToFramePadding();
        ImGui::TextUnformatted(title);
        if (description) hint(description, preview);
        alignField();
    };

    auto comboChoices = [&](const char *id, const char *title, int &index,
                            const std::vector<render::ChoiceMeta> &items,
                            const char *description = nullptr, int preview = 0,
                            unsigned mask = ~0u, const char *overrideName = nullptr) {
        bool picked = false;
        fieldRow(title, description, preview);
        ImGui::PushID(id);
        const char *previewText = overrideName;
        if (!previewText) {
            if (index >= 0 && index < int(items.size()))
                previewText = useChinese ? items[index].cn.c_str() : items[index].en.c_str();
            else
                previewText = "";
        }
        if (ImGui::BeginCombo("##value", previewText)) {
            for (int i = 0; i < int(items.size()); ++i) {
                const bool itemEnabled = items[i].enabled && ((mask & (1u << i)) != 0);
                ImGui::BeginDisabled(!itemEnabled);
                ImGui::PushID(i);
                const char *lbl = useChinese ? items[i].cn.c_str() : items[i].en.c_str();
                if (ImGui::Selectable(lbl, index == i)) {
                    index = i;
                    picked = true;
                }
                if (index == i) ImGui::SetItemDefaultFocus();
                ImGui::PopID();
                ImGui::EndDisabled();
            }
            ImGui::EndCombo();
        }
        ImGui::PopID();
        return picked;
    };

    auto comboStrings = [&](const char *id, const char *title, int &index, const std::vector<std::string> &items) {
        bool picked = false;
        fieldRow(title);
        ImGui::PushID(id);
        const char *preview = (index >= 0 && index < int(items.size())) ? items[index].c_str() : "";
        if (ImGui::BeginCombo("##value", preview)) {
            for (int i = 0; i < int(items.size()); ++i) {
                ImGui::PushID(i);
                if (ImGui::Selectable(items[i].c_str(), index == i)) {
                    index = i;
                    picked = true;
                }
                if (index == i) ImGui::SetItemDefaultFocus();
                ImGui::PopID();
            }
            ImGui::EndCombo();
        }
        ImGui::PopID();
        return picked;
    };

    auto section = [](const char *name) { return ImGui::CollapsingHeader(name, ImGuiTreeNodeFlags_DefaultOpen); };

    // Detail foldout immediately under its preset — flat inside, NO secondary sub-indent!
    auto beginDetails = [&](const char *title, bool &open) {
        ImGui::SetNextItemOpen(open, ImGuiCond_Always);
        open = ImGui::TreeNodeEx(title, ImGuiTreeNodeFlags_NoTreePushOnOpen | ImGuiTreeNodeFlags_SpanAvailWidth);
        if (!open) return false;
        ImGui::PushStyleColor(ImGuiCol_ChildBg, ImVec4(.035f, .064f, .087f, .95f));
        ImGui::BeginChild(title, ImVec2(0, 0),
                          ImGuiChildFlags_Borders | ImGuiChildFlags_AutoResizeY | ImGuiChildFlags_AlwaysAutoResize);
        return true;
    };
    auto endDetails = [&]() {
        ImGui::EndChild();
        ImGui::PopStyleColor();
    };

    auto control = [&](const char *key, const char *fallbackCn, const char *fallbackEn, auto &value,
                       auto minimum, auto maximum, const char *fallbackTip, int preview = 0, const char *fmt = nullptr) {
        ImGui::PushID(key);
        fieldRow(optLabel(key, fallbackCn, fallbackEn), optTooltip(key, fallbackTip), preview);
        bool edited = false;
        using Value = std::decay_t<decltype(value)>;
        if constexpr (std::is_same_v<Value, bool>) {
            edited = ImGui::Checkbox("##state", &value);
        } else if constexpr (std::is_same_v<Value, int>) {
            edited = ImGui::SliderInt("##state", &value, minimum, maximum, fmt ? fmt : "%d", ImGuiSliderFlags_AlwaysClamp);
        } else {
            edited = ImGui::SliderFloat("##state", &value, minimum, maximum, fmt ? fmt : "%.2f", ImGuiSliderFlags_AlwaysClamp);
        }
        ImGui::PopID();
        return edited;
    };

    if (section(tr("renderer.FieldAndVenue"))) {
        comboChoices("arena", tr("renderer.Arena"), s.arena, schema_.arenas);
        comboChoices("venue", tr("globalTopChrome.Stadium"), s.venue, schema_.venues);
    }

    if (hasProps) {
        if (props.panel) ImGui::PushStyleColor(ImGuiCol_Button, ImVec4(.09f, .43f, .55f, 1));
        const bool toggleProps = ImGui::Button(
            props.panel ? tr("renderer.ClosePropsProps") : tr("renderer.OpenPropsProps"),
            {-1, 0});
        if (props.panel) ImGui::PopStyleColor();
        if (toggleProps) props.panel = !props.panel;
    } else {
        props.panel = false;
    }

    if (section(tr("renderer.Rendering"))) {
        comboStrings("device", optLabel("device", tr("globalTopChrome.Gpu"), "Device"), s.device, devices);

        const std::vector<render::ChoiceMeta> fpsChoices = schema_.findOption("targetFps")
            ? schema_.findOption("targetFps")->choices
            : std::vector<render::ChoiceMeta>{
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

        // 1. Quality preset + flat Quality details directly below
        const std::vector<render::ChoiceMeta> qChoices = schema_.findOption("qualityPreset")
            ? schema_.findOption("qualityPreset")->choices
            : std::vector<render::ChoiceMeta>{{"basic", tr("renderModels.Clay"), "CAD"}, {"medium", tr("renderModels.Standard"), "Medium"}, {"high", tr("renderModels.High"), "High"}, {"custom", tr("renderModels.Custom"), "Custom"}};
        int qPreset = s.tier - 1;
        if (comboChoices("qualityPreset", optLabel("qualityPreset", tr("globalTopChrome.Quality"), "Quality"), qPreset, qChoices)) {
            s.tier = qPreset + 1;
            if (qPreset < 3) s.quality = Quality::preset(s.tier);
            else s.details = true;
        }
        auto &q = s.quality;
        s.apply(supported);
        if (beginDetails(tr("render.section.qualityDetails.label"), s.details)) {
            const std::vector<render::ChoiceMeta> matChoices = {{"basic", tr("renderModels.Clay"), "Basic"}, {"pbr", tr("render.option.material.choice.pbr"), "PBR"}};
            const std::vector<render::ChoiceMeta> msaaChoices =
                schema_.findOption("msaa") && !schema_.findOption("msaa")->choices.empty()
                    ? schema_.findOption("msaa")->choices
                    : std::vector<render::ChoiceMeta>{
                          {"off", tr("common.Close"), "Off"}, {"2", "MSAA 2×", "MSAA 2x"}, {"4", "MSAA 4×", "MSAA 4x"},
                          {"8", "MSAA 8×", "MSAA 8x"}};
            const std::vector<render::ChoiceMeta> shadowChoices = {{"off", tr("common.Close"), "Off"}, {"standard", tr("globalTopChrome.Standard"), "Standard"}, {"fine", tr("globalTopChrome.High"), "Fine"}};
            const std::vector<render::ChoiceMeta> afChoices = {{"1", tr("common.Close"), "Off"}, {"2", "2×", "2x"}, {"4", "4×", "4x"}, {"8", "8×", "8x"}, {"16", "16×", "16x"}};
            const std::vector<render::ChoiceMeta> switchChoices = {{"off", tr("common.Close"), "Off"}, {"on", tr("playerSettingsPanel.On"), "On"}};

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
            // BOTH shadow quality AND raster ambient occlusion are greyed out & labelled tr("renderDetailSectionBuilder.RtActive") when HW RT is on!
            const bool hwRtActive = (s.rt >= 2);
            ImGui::BeginDisabled(!q.pbr || hwRtActive);
            comboChoices("shadowQuality", optLabel("shadowQuality", tr("render.option.shadowQuality.label"), "Shadows"), q.shadow, shadowChoices,
                         optTooltip("shadowQuality", tr("render.option.shadowQuality.tooltip")), 0, ~0u,
                         !q.pbr ? noPbr : hwRtActive ? rtTakeover : nullptr);
            if (comboChoices("ambientOcclusion", optLabel("ambientOcclusion", tr("render.option.ambientOcclusion.label"), "Occlusion"), ao, switchChoices,
                             optTooltip("ambientOcclusion", tr("render.option.ambientOcclusion.tooltip")), 0, ~0u,
                             !q.pbr ? noPbr : hwRtActive ? rtTakeover : nullptr))
                q.ao = (ao != 0);
            ImGui::EndDisabled();

            if (before != q) s.tier = 4;
            endDetails();
        }

        // 2. Ray tracing preset (5 options, NO Performance RT!) + flat Ray details directly below
        s.apply(supported);
        ImGui::BeginDisabled(!q.pbr);
        const std::vector<render::ChoiceMeta> rtChoices = schema_.findOption("rayTracing")
            ? schema_.findOption("rayTracing")->choices
            : std::vector<render::ChoiceMeta>{
                  {"off", tr("common.Close"), "Off"}, {"simulated", tr("renderModels.Simulated"), "Simulated"},
                  {"balanced", tr("renderModels.BalancedRt"), "Balanced"}, {"full", tr("renderModels.FullRt"), "Full"}, {"custom", tr("renderModels.Custom"), "Custom"}};
        int rtIndex = s.rayCustom ? 4 : std::clamp(s.rt, 0, 3);
        const unsigned rtMask = supported ? 31u : 3u; // bits 0..4 (off, simulated, balanced, full, custom)
        if (comboChoices("rayTracing", optLabel("rayTracing", tr("globalTopChrome.RayTracing"), "Ray tracing"), rtIndex, rtChoices,
                         nullptr, 0, rtMask)) {
            s.rayCustom = (rtIndex == 4);
            if (s.rayCustom) {
                s.rayDetails = true;
                if (s.requestedRt < 2) s.requestedRt = 2;
            } else {
                s.requestedRt = rtIndex;
                s.rays = RaySettings::preset(rtIndex);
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
            // AO samples: 0..4 (0 = off), independent of raster ambientOcclusion!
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

        // 3. Imaging preset + flat Imaging details directly below
        const std::vector<render::ChoiceMeta> imgChoices = schema_.findOption("imagingPreset")
            ? schema_.findOption("imagingPreset")->choices
            : std::vector<render::ChoiceMeta>{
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
            edited |= control("gamma", tr("render.option.gamma.label"), "Gamma", image.gamma, .65f, 1.5f, tr("render.option.gamma.tooltip"));
            edited |= control("contrast", tr("render.option.contrast.label"), "Contrast", image.contrast, .5f, 1.6f, tr("render.option.contrast.tooltip"));
            edited |= control("saturation", tr("render.option.saturation.label"), "Saturation", image.saturation, 0.f, 2.f, tr("render.option.saturation.tooltip"));
            edited |= control("temperature", tr("render.option.temperature.label"), "Temperature", image.temperature, -.3f, .3f, tr("render.option.temperature.tooltip"));
            edited |= control("tint", tr("render.option.tint.label"), "Tint", image.tint, -.2f, .2f, tr("render.option.tint.tooltip"));

            ImGui::SeparatorText(tr("render.group.imagingDetails.ledGlow.label"));
            edited |= control("bloom", tr("render.option.bloom.label"), "LED bloom", image.bloom, false, true, tr("render.option.bloom.tooltip"));
            ImGui::BeginDisabled(!image.bloom);
            edited |= control("bloomStrength", tr("render.option.bloomStrength.label"), "Bloom strength", image.strength, 0.f, .45f, tr("render.option.bloomStrength.tooltip"));
            edited |= control("bloomThreshold", tr("render.option.bloomThreshold.label"), "Bloom threshold", image.threshold, .1f, 4.f, tr("render.option.bloomThreshold.tooltip"));
            ImGui::EndDisabled();
            edited |= control("whiteCore", tr("render.option.whiteCore.label"), "White core", image.white, false, true, tr("render.option.whiteCore.tooltip"));
            ImGui::BeginDisabled(!image.white);
            edited |= control("whiteCoreStrength", tr("render.option.whiteCoreStrength.label"), "Core strength", image.core, 0.f, .08f, tr("render.option.whiteCoreStrength.tooltip"));
            ImGui::EndDisabled();

            if (edited) s.preset = 3;
            endDetails();
        }
        ImGui::EndDisabled();
    }

    if (s.rt < 2 && s.view == 7) s.view = 1;
    if (section(tr("renderer.CameraControls"))) {
        std::vector<render::ChoiceMeta> viewChoices;
        for (int i = 0; i < 7; ++i) viewChoices.push_back({std::to_string(i + 1), tr(kViews[i].cn), kViews[i].en, i + 1, 0, 0, i == 6, i < 6 || s.rt >= 2});
        int channel = s.view - 1;
        if (comboChoices("view", tr("renderer.Channel"), channel, viewChoices)) s.view = channel + 1;

        fieldRow(tr("renderer.CameraPresets"));
        ImGui::PushStyleVar(ImGuiStyleVar_ItemSpacing, ImVec2(3.f * scale, 6.f * scale));
        ImGui::PushStyleVar(ImGuiStyleVar_FramePadding, ImVec2(scale, 3.f * scale));
        const float camW = (ImGui::GetContentRegionAvail().x - 2 * ImGui::GetStyle().ItemSpacing.x) / 3.f;
        for (int i = 0; i < 3; ++i) {
            if (i) ImGui::SameLine();
            if (pressed(tr(kCameras[i].cn), s.camera == i + 1, camW)) {
                s.camera = i + 1;
                s.locate = true;
            }
        }
        ImGui::PopStyleVar(2);

        int meters = int(speed);
        fieldRow(tr("globalTopChrome.DriveSpeed"));
        if (ImGui::SliderInt("##speed", &meters, 1, 10, "%d m/s", ImGuiSliderFlags_AlwaysClamp))
            speed = float(meters);
    }

    if (section(tr("renderer.Statistics"))) {
        ImGui::TextWrapped("%s  ·  %s", gpu.c_str(),
                           supported ? tr("renderer.HwRtReady") : tr("renderer.NoHwRt"));
        ImGui::Text(tr("renderer.RenderUxUWindowUxU"),
                    renderWidth, renderHeight, windowWidth, windowHeight);
        ImGui::Text("%.1f FPS  ·  %s %.1f ms", 1.f / frameSeconds, useChinese ? tr("renderer.Rendering") : "Render", renderMilliseconds);
        auto usage = [&](const char *name, double app, double total, bool belowRes = false) {
            auto pct = [](double v) {
                if (v < 0) return std::string("—");
                char num[24];
                std::snprintf(num, sizeof(num), "%.1f%%", v);
                return std::string(num);
            };
            ImGui::Text(tr("renderer.SAppSSystemSS"),
                        name, belowRes ? tr("renderer.BelowResolution") : pct(app).c_str(),
                        pct(total).c_str(), load.stale ? tr("renderer.Stale") : "");
        };
        usage("CPU", load.processCpu, load.totalCpu, load.cpuBelowResolution);
        usage("GPU", load.processGpu, load.totalGpu);
    }

    ImGui::TextDisabled("%s", tr("renderer.WasdMoveWheelSpeedHUi"));
    ImGui::End();

    // ---------------- Field Props Panel (Standalone Mode, Flattened!) ----------------
    propsRect = {};
    if (props.panel) {
        const float width = std::min(570.f * scale, w - 2 * margin);
        ImGui::SetNextWindowPos({std::min(size.x + 2 * margin, w - margin - width), margin});
        beginPanel(tr("hud.Props"), width, &props.panel);
        propPanel(s, props);
        ImGui::End();
    }

    if (s.view == 7 && s.rt >= 2) {
        auto *dl = ImGui::GetBackgroundDrawList();
        const float cx = w * .5f;
        const char *leftTxt = tr("renderer.RawRt");
        const char *rightTxt = s.rays.denoise ? tr("renderer.DenoisedRt")
                                              : tr("renderer.DenoiserOff");
        auto drawBadge = [&](const char *labelText, float x, ImU32 borderCol) {
            const ImVec2 ts = ImGui::CalcTextSize(labelText);
            const ImVec2 pad(10.f * scale, 5.f * scale);
            const ImVec2 p0(x, margin);
            const ImVec2 p1(x + ts.x + pad.x * 2, margin + ts.y + pad.y * 2);
            dl->AddRectFilled(p0, p1, IM_COL32(10, 16, 24, 215), 4.f * scale);
            dl->AddRect(p0, p1, borderCol, 4.f * scale, 0, 1.5f);
            dl->AddText({p0.x + pad.x, p0.y + pad.y}, IM_COL32(236, 244, 252, 255), labelText);
        };
        const ImVec2 lsz = ImGui::CalcTextSize(leftTxt);
        drawBadge(leftTxt, cx - lsz.x - 32.f * scale, IM_COL32(244, 162, 97, 230));
        drawBadge(rightTxt, cx + 12.f * scale, IM_COL32(54, 217, 124, 230));
    }

    ImGui::Render();
}
