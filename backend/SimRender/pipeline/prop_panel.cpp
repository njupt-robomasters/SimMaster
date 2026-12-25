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

void Overlay::propPanel(simrender::PanelState &s, PropState &props) {
    const bool useChinese = chinese && s.useChinese;
    auto tr = [&](const char *key) { return schema_.text(key, useChinese); };
    auto fieldRow = [&](const char *title) {
        ImGui::AlignTextToFramePadding();
        ImGui::TextUnformatted(title);
        alignField();
    };
    const auto at = ImGui::GetWindowPos(), extent = ImGui::GetWindowSize();
    propsRect = {int(at.x), int(at.y), int(at.x + extent.x), int(at.y + extent.y)};

    if (ImGui::Button(tr("props.action.resetAll"), {-1, 0})) props.reset();
    const float tabW = (ImGui::GetContentRegionAvail().x - 4 * ImGui::GetStyle().ItemSpacing.x) / 5.f;
    for (int i = 0; i < 5; ++i) {
        if (i) ImGui::SameLine();
        if (props.tab == i) ImGui::PushStyleColor(ImGuiCol_Button, ImVec4(.09f, .43f, .55f, 1));
        const char *tLbl = useChinese ? schema_.props.tabs[i].first.c_str() : schema_.props.tabs[i].second.c_str();
        if (ImGui::Button(tLbl, {tabW, 30.f * scale})) props.tab = i;
        if (props.tab == i) ImGui::PopStyleColor();
    }

    fieldRow(tr("renderer.Side"));
    const float sideW = (ImGui::GetContentRegionAvail().x - ImGui::GetStyle().ItemSpacing.x) / 2.f;
    for (int i = 0; i < 2; ++i) {
        if (i) ImGui::SameLine();
        const char *side = (props.tab == 3)
            ? (i ? tr("props.team.1.outpost") : tr("props.team.0.outpost"))
            : (i ? tr("refereeEngine.Blue") : tr("refereeEngine.Red"));
        if (pressed(side, props.team == i, sideW)) props.team = i;
    }
    if (ImGui::Button(tr("props.action.locate"))) {
        s.camera = 4 + props.tab;
        s.locate = true;
    }
    ImGui::SameLine();
    ImGui::TextDisabled("%s", tr("renderer.ViewSelectedSide"));

    ImGui::BeginDisabled(props.locked());
    ImGui::PushID(props.tab);
    ImGui::PushID(props.team);
    auto &e = props.energy[props.team];
    auto &b = props.base[props.team];
    auto &o = props.outpost[props.team];
    auto &c = props.core[props.team];
    auto &station = props.station[props.team];
    int *selected[] = {&b.preset, &station.preset, &e.preset, &o.preset, &c.preset};
    int &preset = *selected[props.tab];

    auto choices = [&](const char *title, int &value, const std::vector<std::string> &names, const char *tip = nullptr) {
        ImGui::PushID(title);
        fieldRow(title);
        const float cell = (ImGui::GetContentRegionAvail().x - (names.size() - 1) * ImGui::GetStyle().ItemSpacing.x) / float(names.size());
        bool changed = false;
        for (int idx = 0; idx < int(names.size()); ++idx) {
            if (idx) ImGui::SameLine();
            if (pressed(tr(names[idx].c_str()), value == idx, cell)) {
                value = idx;
                preset = -1;
                changed = true;
            }
            if (tip && ImGui::IsItemHovered(ImGuiHoveredFlags_AllowWhenDisabled)) ImGui::SetTooltip("%s", tip);
        }
        ImGui::PopID();
        return changed;
    };
    auto slider = [&](const char *title, double &value, float lo, float hi, const char *fmt) {
        float cur = float(value);
        fieldRow(title);
        ImGui::PushID(title);
        const bool edited = ImGui::SliderFloat("##value", &cur, lo, hi, fmt, ImGuiSliderFlags_AlwaysClamp);
        ImGui::PopID();
        if (!edited) return false;
        value = cur;
        preset = -1;
        return true;
    };
    auto health = [&](Tower &tower, int limit) {
        fieldRow(tr("renderer.Hp"));
        const float avail = ImGui::GetContentRegionAvail().x;
        const float inputW = std::min(76.f * scale, avail * 0.36f);
        const float gap = ImGui::GetStyle().ItemInnerSpacing.x;
        ImGui::SetNextItemWidth(std::max(40.f, avail - inputW - gap));
        if (ImGui::SliderInt("##hp_slider", &tower.hp, 0, limit, "%d", ImGuiSliderFlags_AlwaysClamp)) preset = -1;
        ImGui::SameLine(0, gap);
        ImGui::SetNextItemWidth(inputW);
        int typed = tower.hp;
        if (ImGui::InputInt("##hp_input", &typed, 0, 0, ImGuiInputTextFlags_EnterReturnsTrue)) {
            tower.hp = std::clamp(typed, 0, limit);
            preset = -1;
        }
        if (ImGui::IsItemDeactivatedAfterEdit()) {
            tower.hp = std::clamp(typed, 0, limit);
            preset = -1;
        }
    };

    if (props.tab == 0) {
        ImGui::SeparatorText(tr("renderer.LightsAndState"));
        health(b, 10000);
        ImGui::SeparatorText(tr("renderer.Pose"));
        double percent = 100.0 * b.opening;
        if (slider(tr("renderer.Opening"), percent, 0.f, 100.f, "%.0f%%")) {
            b.opening = percent / 100.0;
            b.direction = 0;
        }
        slider(tr("renderer.TopOffset"), b.offsetMm, -280.f, 280.f, "%.0f mm");
    } else if (props.tab == 1) {
        ImGui::SeparatorText(tr("renderer.Pose"));
        double door = 100.0 * station.door;
        if (slider(tr("renderer.GateOpening"), door, 0.f, 100.f, "%.0f%%")) station.door = door / 100.0;
    } else if (props.tab == 2) {
        if (!e.custom) {
            e.center = e.stage != 0;
            for (int idx = 0; idx < 5; ++idx)
                e.blades[idx] = (e.stage == 2 || e.stage == 3) ? 4
                              : (e.completed & (1 << idx))     ? 3
                              : (e.mask & (1 << idx))          ? (props.energyBig ? 2 : 1)
                                                               : 0;
        }
        ImGui::SeparatorText(tr("renderer.LightsAndState"));
        for (int idx = 0; idx < 5; ++idx)
            e.custom |= choices((tr("renderer.Blade") + std::to_string(idx + 1)).c_str(), e.blades[idx], schema_.props.energyBladeStates);
        e.custom |= choices(tr("renderer.CenterR"), e.center, schema_.props.energyCenterStates);
        ImGui::SeparatorText(tr("renderer.Pose"));
        int motion = props.energyRunning ? (props.reverse != bool(props.team) ? 1 : 2) : 0;
        if (choices(tr("hud.Rotate"), motion, schema_.props.motionStates)) {
            props.energyRunning = (motion != 0);
            if (motion) props.reverse = (motion == 1) != bool(props.team);
        }
    } else if (props.tab == 3) {
        ImGui::SeparatorText(tr("renderer.LightsAndState"));
        choices(tr("renderer.LightColor"), o.color, schema_.props.outpostColors);
        health(o, 1000);
        ImGui::SeparatorText(tr("renderer.Pose"));
        int spin = o.spinning ? (o.reverse ? 1 : 2) : 0;
        if (choices(tr("hud.Rotate"), spin, schema_.props.motionStates)) {
            o.setSpin(spin);
        }
    } else {
        // UI-1.1: Tech Core simplified to ONLY Target Angle + 6-DOF Pose, editable LIVE mid-demo!
        ImGui::EndDisabled();
        ImGui::SeparatorText(tr("renderer.Target6DofPose"));
        fieldRow(tr("hud.TargetAngle"));
        if (ImGui::SliderInt("##target", &c.target, -90, 90, "%d°", ImGuiSliderFlags_AlwaysClamp)) {
            c.target = int(std::round(c.target / 5.0)) * 5;
            preset = -1;
            if (c.level != 0) c.advance(0);
        }
        const char *coords[] = {"X", "Y", "Z", tr("hud.Yaw"), tr("hud.Tilt"), tr("hud.Roll")};
        for (int idx = 0; idx < 6; ++idx) {
            double val = std::clamp(c.pose[idx], Core::lower[idx], Core::upper[idx]);
            if (slider(coords[idx], val, float(Core::lower[idx]), float(Core::upper[idx]), idx < 3 ? "%.0f mm" : "%.1f°")) {
                c.setPose(idx, val);
                if (c.level != 0) c.advance(0);
            }
        }
        if (c.residual > .5) ImGui::TextColored({1, .65f, .2f, 1}, tr("renderer.TargetOutOfReachIkResidual"), c.residual);
        ImGui::BeginDisabled(props.locked());
    }

    if (props.tab == 2 || props.tab == 4) {
        ImGui::SeparatorText(tr("renderer.InteractiveDemo"));
        if (props.tab == 2) {
            props.energySpec = props.energyBig ? 1 : 0;
            if (choices(tr("renderer.Type"), props.energySpec, schema_.props.energySpecsCn))
                props.energyBig = (props.energySpec != 0);
        } else {
            choices(tr("renderer.Difficulty"), props.difficulty, schema_.props.coreDifficulties);
        }
    }
    ImGui::EndDisabled();

    if (props.tab == 2 || props.tab == 4) {
        const float btnW = (ImGui::GetContentRegionAvail().x - ImGui::GetStyle().ItemSpacing.x) / 2.f;
        const bool locked = props.locked();
        const bool stepping = props.inStepMode();
        const bool readyStep = props.canStep();
        const auto [stepCur, stepTot] = props.stepProgress();
        char leftLabel[64];
        if (!locked) std::snprintf(leftLabel, sizeof(leftLabel), "%s###stepbtn", tr("hud.Step"));
        else if (stepping && readyStep) std::snprintf(leftLabel, sizeof(leftLabel), tr("renderer.NextDDStepbtn"), stepCur, stepTot);
        else if (stepping) std::snprintf(leftLabel, sizeof(leftLabel), tr("renderer.MovingDDStepbtn"), stepCur, stepTot);
        else std::snprintf(leftLabel, sizeof(leftLabel), "%s###stepbtn", tr("props.action.stepAutoLocked"));

        const bool leftEnabled = !locked || (stepping && readyStep);
        ImGui::BeginDisabled(!leftEnabled);
        if (stepping && readyStep) ImGui::PushStyleColor(ImGuiCol_Button, ImVec4(.06f, .52f, .62f, 1));
        if (ImGui::Button(leftLabel, {btnW, 30.f * scale})) {
            if (!locked) props.interact(false);
            else props.nextStep();
        }
        if (stepping && readyStep) ImGui::PopStyleColor();
        ImGui::EndDisabled();

        ImGui::SameLine();
        const char *rightLabel = !locked ? tr("renderer.AutoDemoAutobtn")
                               : stepping ? tr("renderer.FinishAutoAutobtn")
                                          : tr("renderer.AutoRunningAutobtn");
        const bool rightEnabled = !locked || stepping;
        ImGui::BeginDisabled(!rightEnabled);
        if (stepping) ImGui::PushStyleColor(ImGuiCol_Button, ImVec4(.12f, .48f, .38f, 1));
        if (ImGui::Button(rightLabel, {btnW, 30.f * scale})) {
            if (!locked) props.interact(true);
            else props.resumeAuto();
        }
        if (stepping) ImGui::PopStyleColor();
        ImGui::EndDisabled();
    }

    if (ImGui::Button(tr("props.action.resetDevice"), {-1, 0})) props.resetObject(props.tab);
    ImGui::PopID();
    ImGui::PopID();
}
