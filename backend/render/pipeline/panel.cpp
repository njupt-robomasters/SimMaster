#include "overlay.hpp"
#include "panel_options.hpp"
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <vector>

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

constexpr const char *kCameras[] = {"renderer.Overview", "renderer.Sideline", "renderer.TopDown"};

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
    render::alignPanelField(scale);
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

    const render::PanelOptions options{schema_, useChinese, w, h, scale, pos, size, s.hint};
    auto section = [](const char *name) { return ImGui::CollapsingHeader(name, ImGuiTreeNodeFlags_DefaultOpen); };

    if (section(tr("renderer.FieldAndVenue"))) {
        options.comboChoices("arena", tr("renderer.Arena"), s.arena, schema_.arenas);
        const auto &venues = schema_.venues;
        const auto venue = std::find_if(venues.begin(), venues.end(), [&](const auto &v) { return v.value == s.venueId; });
        int index = static_cast<int>(venue - venues.begin());
        if (options.comboChoices("venue", tr("globalTopChrome.Stadium"), index, venues))
            s.venueId = venues[index].value;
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

    if (section(tr("renderer.Rendering"))) options.draw(s, supported, devices);

    if (s.rt < 2 && s.view == 7) s.view = 1;
    if (section(tr("renderer.CameraControls"))) {
        std::vector<render::ChoiceMeta> viewChoices;
        for (int i = 0; i < 7; ++i)
            viewChoices.push_back({std::to_string(i + 1), tr(kViews[i].cn), kViews[i].en, i + 1,
                                   0, 0, i == 6, i < 6 || s.rt >= 2});
        int channel = s.view - 1;
        if (options.comboChoices("view", tr("renderer.Channel"), channel, viewChoices)) s.view = channel + 1;

        options.fieldRow(tr("renderer.CameraPresets"));
        ImGui::PushStyleVar(ImGuiStyleVar_ItemSpacing, ImVec2(3.f * scale, 6.f * scale));
        ImGui::PushStyleVar(ImGuiStyleVar_FramePadding, ImVec2(scale, 3.f * scale));
        const float camW = (ImGui::GetContentRegionAvail().x - 2 * ImGui::GetStyle().ItemSpacing.x) / 3.f;
        for (int i = 0; i < 3; ++i) {
            if (i) ImGui::SameLine();
            if (pressed(tr(kCameras[i]), s.camera == i + 1, camW)) {
                s.camera = i + 1;
                s.locate = true;
            }
        }
        ImGui::PopStyleVar(2);

        int meters = int(speed);
        options.fieldRow(tr("globalTopChrome.DriveSpeed"));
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
