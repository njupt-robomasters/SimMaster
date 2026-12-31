#pragma once
#include "platform.hpp"
#include <imgui.h>

namespace render::platform::detail {

inline bool editImGuiNumber(bool ui, int character, ImGuiKey key, bool down) {
    if (!ui) return false;
    auto &io = ImGui::GetIO();
    if (key != ImGuiKey_None && (!down || io.WantTextInput)) io.AddKeyEvent(key, down);
    if (!io.WantTextInput || !down) return false;
    if (character) io.AddInputCharacter(static_cast<unsigned int>(character));
    return true;
}

struct WindowState {
    Diligent::NativeWindow native{};
    InputState keys{};
    unsigned buttons = 0;
    bool ui = false;
    bool capturedByUi = false;
    int mx = 0, my = 0;
    float uiScaleX = 1.f, uiScaleY = 1.f;
    unsigned modifiers = 0;
    float wheelRemainder = 0.f;
    UiRect mainPanel{}, propsPanel{};

    void pointer(int x, int y) {
        if (ui) ImGui::GetIO().AddMousePosEvent(x * uiScaleX, y * uiScaleY);
        if (buttons && !capturedByUi) {
            keys.dx += x - mx;
            keys.dy += y - my;
        }
        mx = x;
        my = y;
    }

    void button(int index, bool down, int x, int y) {
        pointer(x, y);
        if (ui) ImGui::GetIO().AddMouseButtonEvent(index, down);
        if (down && !buttons) {
            const float ux = x * uiScaleX;
            const float uy = y * uiScaleY;
            auto inside = [&](const UiRect &r) {
                return ux >= r.left && ux < r.right && uy >= r.top && uy < r.bottom;
            };
            capturedByUi = ui && (inside(mainPanel) || inside(propsPanel) ||
                                  ImGui::IsPopupOpen(nullptr, ImGuiPopupFlags_AnyPopupId | ImGuiPopupFlags_AnyPopupLevel));
        }
        const unsigned mask = 1u << index;
        buttons = down ? (buttons | mask) : (buttons & ~mask);
        if (!buttons) capturedByUi = false;
    }

    void wheel(float steps) {
        if (ui && ImGui::GetIO().WantCaptureMouse) {
            ImGui::GetIO().AddMouseWheelEvent(0, steps);
        } else {
            wheelRemainder += steps;
            const int ticks = static_cast<int>(wheelRemainder);
            keys.wheel += static_cast<float>(ticks);
            wheelRemainder -= static_cast<float>(ticks);
        }
    }
};

} // namespace render::platform::detail
