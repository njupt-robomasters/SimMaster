#include "platform.hpp"

#include <windows.h>
#include <windowsx.h>
#include <imm.h>

#include "window_input.hpp"
#include "win_utf8.hpp"

#include <algorithm>
#include <memory>
#include <stdexcept>

namespace render::platform {

namespace {

constexpr auto kWindowClass = L"RenderWindow";

} // namespace

struct NativeWindow::Impl : detail::WindowState {
    bool displayDirty = true;
    bool displayRefreshDirty = true;
    HMONITOR activeMonitor = nullptr;
    double cachedRefreshHz = 60.0;

    void releaseButtons() {
        if (!buttons) return;
        buttons = 0;
        capturedByUi = false;
        if (ui) {
            ImGui::GetIO().AddMouseButtonEvent(0, false);
            ImGui::GetIO().AddMouseButtonEvent(1, false);
        }
    }

    void cancel() {
        releaseButtons();
        keys = {};
        modifiers = 0;
        wheelRemainder = 0.f;
    }

    void key(unsigned code, bool down, bool repeat) {
        switch (code) {
        case 'W': keys.w = down; break;
        case 'S': keys.s = down; break;
        case 'A': keys.a = down; break;
        case 'D': keys.d = down; break;
        case VK_LSHIFT:
        case VK_RSHIFT:
        case VK_LCONTROL:
        case VK_RCONTROL: {
            const unsigned mask = 1u << (code - VK_LSHIFT);
            modifiers = down ? (modifiers | mask) : (modifiers & ~mask);
            keys.rise = (modifiers & 3u) != 0;
            keys.descend = (modifiers & 12u) != 0;
            break;
        }
        }
        if (down && !repeat && code == 'H') keys.toggleHud = true;
    }

    static LRESULT CALLBACK wndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
        if (msg == WM_NCCREATE) {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA,
                              reinterpret_cast<LONG_PTR>(reinterpret_cast<CREATESTRUCTW *>(lp)->lpCreateParams));
        }
        auto *self = reinterpret_cast<Impl *>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
        if (self) {
            const int x = GET_X_LPARAM(lp), y = GET_Y_LPARAM(lp);
            switch (msg) {
            case WM_MOVE: self->displayDirty = true; break;
            case WM_DISPLAYCHANGE:
            case WM_DPICHANGED:
                self->displayDirty = true;
                self->displayRefreshDirty = true;
                break;
            case WM_ERASEBKGND: return 1;
            case WM_MOUSEMOVE: self->pointer(x, y); return 0;
            case WM_LBUTTONDOWN:
            case WM_RBUTTONDOWN:
                if (IsWindowVisible(hwnd) && GetForegroundWindow() == hwnd) SetCapture(hwnd);
                self->button(msg == WM_RBUTTONDOWN, true, x, y);
                return 0;
            case WM_LBUTTONUP:
            case WM_RBUTTONUP:
                self->button(msg == WM_RBUTTONUP, false, x, y);
                if (!(wp & (MK_LBUTTON | MK_RBUTTON)) && GetCapture() == hwnd) ReleaseCapture();
                return 0;
            case WM_MOUSEWHEEL:
                self->wheel(static_cast<float>(GET_WHEEL_DELTA_WPARAM(wp)) / WHEEL_DELTA);
                return 0;
            case WM_CAPTURECHANGED: self->releaseButtons(); return 0;
            case WM_ACTIVATE:
                if (LOWORD(wp) != WA_INACTIVE) break;
                [[fallthrough]];
            case WM_CANCELMODE:
            case WM_KILLFOCUS:
                if (self->ui) ImGui::GetIO().AddKeyEvent(ImGuiMod_Ctrl, false);
                self->cancel();
                break;
            case WM_KEYDOWN:
            case WM_KEYUP:
            case WM_SYSKEYDOWN:
            case WM_SYSKEYUP: {
                const bool down = (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN);
                if (self->ui && (wp == VK_CONTROL || wp == VK_LCONTROL || wp == VK_RCONTROL))
                    ImGui::GetIO().AddKeyEvent(ImGuiMod_Ctrl, down);
                const ImGuiKey editKey = wp == VK_RETURN ? ImGuiKey_Enter
                                       : wp == VK_BACK   ? ImGuiKey_Backspace
                                       : wp == VK_DELETE ? ImGuiKey_Delete
                                       : wp == VK_LEFT   ? ImGuiKey_LeftArrow
                                       : wp == VK_RIGHT  ? ImGuiKey_RightArrow
                                       : wp == VK_ESCAPE ? ImGuiKey_Escape
                                                         : ImGuiKey_None;
                const int digit = (wp >= '0' && wp <= '9') ? static_cast<int>(wp)
                                : (wp >= VK_NUMPAD0 && wp <= VK_NUMPAD9) ? static_cast<int>(wp - VK_NUMPAD0 + '0')
                                : (wp == VK_SUBTRACT || wp == VK_OEM_MINUS) ? '-'
                                : (wp == VK_DECIMAL || wp == VK_OEM_PERIOD) ? '.'
                                                                            : 0;
                if (detail::editImGuiNumber(self->ui, digit, editKey, down)) return 0;
                unsigned scan = (static_cast<unsigned>(lp) >> 16) & 255u;
                if (lp & (1u << 24)) scan |= 0xe000u;
                const unsigned physical = MapVirtualKeyW(scan, MAPVK_VSC_TO_VK_EX);
                unsigned code = static_cast<unsigned>(wp);
                if (code == VK_PROCESSKEY || code == VK_SHIFT || code == VK_CONTROL ||
                    physical == 'W' || physical == 'A' || physical == 'S' || physical == 'D' ||
                    (physical >= VK_LSHIFT && physical <= VK_RCONTROL)) {
                    code = physical ? physical : code;
                }
                if (down && code == VK_ESCAPE) PostQuitMessage(0);
                self->key(code, down, (lp & (1u << 30)) != 0);
                if ((msg == WM_SYSKEYDOWN || msg == WM_SYSKEYUP) && (lp & (1u << 29))) break;
                return 0;
            }
            }
        }
        if (msg == WM_CLOSE || (msg == WM_KEYDOWN && wp == VK_ESCAPE)) {
            PostQuitMessage(0);
            return 0;
        }
        if (msg == WM_DPICHANGED) {
            auto *rect = reinterpret_cast<const RECT *>(lp);
            SetWindowPos(hwnd, nullptr, rect->left, rect->top, rect->right - rect->left, rect->bottom - rect->top,
                         SWP_NOZORDER | SWP_NOACTIVATE);
            return 0;
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    }
};

NativeWindow::NativeWindow(unsigned width, unsigned height, bool noActivate, bool hidden, bool adaptiveDefault)
    : impl_(std::make_unique<Impl>()) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    WNDCLASSW wc{};
    wc.lpfnWndProc = Impl::wndProc;
    wc.lpszClassName = kWindowClass;
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    RegisterClassW(&wc);

    const DWORD extStyle = noActivate ? WS_EX_NOACTIVATE : 0;
    RECT workArea{};
    bool haveWorkArea = false;
    if (adaptiveDefault) {
        MONITORINFO info{};
        info.cbSize = sizeof(info);
        auto primary = MonitorFromPoint(POINT{0, 0}, MONITOR_DEFAULTTOPRIMARY);
        if (GetMonitorInfoW(primary, &info)) {
            workArea = info.rcWork;
            const unsigned ww = static_cast<unsigned>(workArea.right - workArea.left);
            const unsigned wh = static_cast<unsigned>(workArea.bottom - workArea.top);
            const unsigned maxW = static_cast<unsigned>(ww * 0.8);
            const unsigned maxH = static_cast<unsigned>(wh * 0.8);
            width = std::min(maxW, static_cast<unsigned>(maxH * (16.0 / 9.0)));
            height = static_cast<unsigned>(width * (9.0 / 16.0));
            haveWorkArea = width > 0 && height > 0;
        }
    }
    HWND hwnd = CreateWindowExW(extStyle, kWindowClass, L"SimMaster Render", WS_OVERLAPPEDWINDOW,
                                CW_USEDEFAULT, CW_USEDEFAULT, static_cast<int>(width), static_cast<int>(height),
                                nullptr, nullptr, wc.hInstance, impl_.get());
    if (!hwnd) throw std::runtime_error("Win32 window creation failed");
    ImmAssociateContext(hwnd, nullptr);
    impl_->native.hWnd = hwnd;

    RECT rect{0, 0, static_cast<LONG>(width), static_cast<LONG>(height)};
    AdjustWindowRectExForDpi(&rect, WS_OVERLAPPEDWINDOW, FALSE, extStyle, GetDpiForWindow(hwnd));
    int x = CW_USEDEFAULT, y = CW_USEDEFAULT;
    UINT flags = SWP_NOACTIVATE;
    if (haveWorkArea) {
        x = workArea.left + ((workArea.right - workArea.left) - (rect.right - rect.left)) / 2;
        y = workArea.top + ((workArea.bottom - workArea.top) - (rect.bottom - rect.top)) / 2;
    } else {
        flags |= SWP_NOMOVE;
    }
    if (!noActivate) flags |= SWP_NOZORDER;
    SetWindowPos(hwnd, noActivate ? HWND_BOTTOM : nullptr, x, y, rect.right - rect.left, rect.bottom - rect.top, flags);
    if (!hidden) ShowWindow(hwnd, noActivate ? SW_SHOWNOACTIVATE : SW_SHOWNORMAL);
    if (noActivate) SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
}

NativeWindow::~NativeWindow() {
    if (!impl_) return;
    impl_->ui = false;
    auto hwnd = static_cast<HWND>(impl_->native.hWnd);
    if (hwnd) {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
        DestroyWindow(hwnd);
    }
    UnregisterClassW(kWindowClass, GetModuleHandleW(nullptr));
}

bool NativeWindow::poll() {
    MSG msg{};
    while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
        if (msg.message == WM_QUIT) return false;
        DispatchMessageW(&msg);
    }
    return true;
}

void NativeWindow::showAfterFirstFrame(bool noActivate) {
    auto hwnd = static_cast<HWND>(impl_->native.hWnd);
    if (IsWindowVisible(hwnd)) return;
    ShowWindow(hwnd, noActivate ? SW_SHOWNOACTIVATE : SW_SHOWNORMAL);
    if (noActivate) SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
}

InputState NativeWindow::consumeInput() {
    auto out = impl_->keys;
    impl_->keys.wheel = 0;
    impl_->keys.dx = impl_->keys.dy = 0;
    impl_->keys.toggleHud = false;
    return out;
}

std::pair<unsigned, unsigned> NativeWindow::size() const {
    auto hwnd = static_cast<HWND>(impl_->native.hWnd);
    RECT rect{};
    if (IsIconic(hwnd) || !GetClientRect(hwnd, &rect)) return {0, 0};
    return {static_cast<unsigned>(rect.right), static_cast<unsigned>(rect.bottom)};
}

float NativeWindow::dpiScale() const {
    const UINT dpi = GetDpiForWindow(static_cast<HWND>(impl_->native.hWnd));
    return std::clamp(dpi ? static_cast<float>(dpi) / 96.f : static_cast<float>(size().second) / 1080.f, 1.f, 2.5f);
}

double NativeWindow::displayRefreshHz() {
    if (!impl_->displayDirty) return impl_->cachedRefreshHz;
    impl_->displayDirty = false;
    const auto mon = MonitorFromWindow(static_cast<HWND>(impl_->native.hWnd), MONITOR_DEFAULTTONEAREST);
    const bool changed = impl_->displayRefreshDirty || mon != impl_->activeMonitor;
    impl_->displayRefreshDirty = false;
    impl_->activeMonitor = mon;
    if (!changed) return impl_->cachedRefreshHz;

    double nextRefresh = 60.0;
    MONITORINFOEXW info{};
    info.cbSize = sizeof(info);
    if (GetMonitorInfoW(mon, &info)) {
        DEVMODEW mode{};
        mode.dmSize = sizeof(mode);
        if (EnumDisplaySettingsW(info.szDevice, ENUM_CURRENT_SETTINGS, &mode) && mode.dmDisplayFrequency > 1)
            nextRefresh = mode.dmDisplayFrequency;
        UINT32 pathCount = 0, modeCount = 0;
        if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &pathCount, &modeCount) == ERROR_SUCCESS) {
            std::vector<DISPLAYCONFIG_PATH_INFO> paths(pathCount);
            std::vector<DISPLAYCONFIG_MODE_INFO> configs(modeCount);
            if (QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &pathCount, paths.data(), &modeCount, configs.data(), nullptr) == ERROR_SUCCESS) {
                for (UINT32 i = 0; i < pathCount; ++i) {
                    const auto &src = paths[i].sourceInfo;
                    DISPLAYCONFIG_SOURCE_DEVICE_NAME name{};
                    name.header = {DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, sizeof(name), src.adapterId, src.id};
                    const auto rate = paths[i].targetInfo.refreshRate;
                    if (rate.Numerator && rate.Denominator &&
                        DisplayConfigGetDeviceInfo(&name.header) == ERROR_SUCCESS &&
                        !lstrcmpiW(name.viewGdiDeviceName, info.szDevice)) {
                        nextRefresh = static_cast<double>(rate.Numerator) / rate.Denominator;
                        break;
                    }
                }
            }
        }
    }
    impl_->cachedRefreshHz = nextRefresh;
    return impl_->cachedRefreshHz;
}

void NativeWindow::setTitle(const std::string &text) {
    SetWindowTextW(static_cast<HWND>(impl_->native.hWnd), detail::utf8ToWide(text).c_str());
}

void NativeWindow::setUiEnabled(bool enabled) { impl_->ui = enabled; }

void NativeWindow::setUiScale(unsigned cw, unsigned ch, unsigned rw, unsigned rh) {
    impl_->uiScaleX = cw ? static_cast<float>(rw) / cw : 1.f;
    impl_->uiScaleY = ch ? static_cast<float>(rh) / ch : 1.f;
}

void NativeWindow::setUiPanelRects(UiRect mainPanel, UiRect propsPanel) {
    impl_->mainPanel = mainPanel;
    impl_->propsPanel = propsPanel;
}

void NativeWindow::cancelInput() { impl_->cancel(); }

const Diligent::NativeWindow &NativeWindow::nativeHandle() const { return impl_->native; }

} // namespace render::platform
