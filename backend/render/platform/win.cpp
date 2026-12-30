#include "platform.hpp"
#include "logger.hpp"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <timeapi.h>
#include <windowsx.h>
#include <shellapi.h>
#include <imm.h>
#include <pdh.h>
#include <pdhmsg.h>
#include <d3d12.h>
#include <d3d12sdklayers.h>
#include <dxgi1_5.h>
#include <winternl.h>
#include <d3dkmthk.h>
#include <wrl/client.h>

#include "Graphics/GraphicsEngineD3D12/interface/EngineFactoryD3D12.h"
#include "Graphics/GraphicsEngineD3D12/interface/FenceD3D12.h"
#include "Graphics/GraphicsEngineD3D12/interface/RenderDeviceD3D12.h"
#include "Graphics/GraphicsEngineD3D12/interface/SwapChainD3D12.h"

#include <imgui.h>
#include <algorithm>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <cwctype>
#include <io.h>
#include <map>
#include <mutex>
#include <stdexcept>
#include <thread>

using namespace Diligent;
namespace fs = std::filesystem;

namespace RenderDXGI {
thread_local DXGI_SWAP_EFFECT effect = DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;
DWORD WaitForSlot(HANDLE handle) {
    return WaitForSingleObject(handle, 500);
}
} // namespace RenderDXGI

namespace render::platform {

std::vector<std::string> commandLine(int, char **) {
    int count = 0;
    auto args = CommandLineToArgvW(GetCommandLineW(), &count);
    if (!args) throw std::runtime_error("Cannot parse Windows command line");
    std::unique_ptr<void, decltype(&LocalFree)> owner(args, LocalFree);
    std::vector<std::string> result;
    for (int i = 0; i < count; ++i) result.push_back(fs::path(args[i]).u8string());
    return result;
}

namespace {

constexpr auto kWindowClass = L"RenderWindow";

std::wstring utf8ToWide(const std::string &s) {
    if (s.empty()) return {};
    const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    std::wstring out(static_cast<size_t>(n), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), n);
    return out;
}

void DILIGENT_CALL_TYPE diligentMessageCallback(DEBUG_MESSAGE_SEVERITY severity, const Char *message,
                                                const Char *, const Char *, int) {
    const LogLevel lvl = severity >= DEBUG_MESSAGE_SEVERITY_ERROR       ? LogLevel::Error
                       : severity >= DEBUG_MESSAGE_SEVERITY_WARNING     ? LogLevel::Warn
                                                                        : LogLevel::Debug;
    logMsg(lvl, severity >= DEBUG_MESSAGE_SEVERITY_FATAL_ERROR ? "[FATAL][Diligent] " : "[Diligent] ", message ? message : "");
}

IEngineFactoryD3D12 *getFactory() {
    auto *factory = GetEngineFactoryD3D12();
    if (!factory->LoadD3D12()) throw std::runtime_error("Cannot load Direct3D 12");
    factory->SetMessageCallback(diligentMessageCallback);
    return factory;
}

bool editImGuiNumber(bool ui, int character, ImGuiKey key, bool down) {
    if (!ui) return false;
    auto &io = ImGui::GetIO();
    if (key != ImGuiKey_None && (!down || io.WantTextInput)) io.AddKeyEvent(key, down);
    if (!io.WantTextInput || !down) return false;
    if (character) io.AddInputCharacter(static_cast<unsigned int>(character));
    return true;
}

struct WinsockInit {
    WinsockInit() {
        WSADATA data{};
        WSAStartup(MAKEWORD(2, 2), &data);
    }
    ~WinsockInit() { WSACleanup(); }
};

void ensureWinsock() {
    static WinsockInit init;
    (void)init;
}

} // namespace

// ---------------- NativeWindow (Win32) ----------------

struct NativeWindow::Impl {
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
    bool displayDirty = true;
    bool displayRefreshDirty = true;
    HMONITOR activeMonitor = nullptr;
    double cachedRefreshHz = 60.0;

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
                if (editImGuiNumber(self->ui, digit, editKey, down)) return 0;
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
    SetWindowTextW(static_cast<HWND>(impl_->native.hWnd), utf8ToWide(text).c_str());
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

// ---------------- Graphics Backend (D3D12) ----------------

std::vector<AdapterInfo> enumerateAdapters(bool enableDebugLayer, bool allowSoftware) {
    if (enableDebugLayer) {
        Microsoft::WRL::ComPtr<ID3D12Debug> debug;
        if (SUCCEEDED(D3D12GetDebugInterface(IID_PPV_ARGS(&debug)))) {
            debug->EnableDebugLayer();
            logMsg(LogLevel::Info, "DX12 debug layer enabled");
        }
    }
    auto *factory = getFactory();
    constexpr Version kMinVer{11, 0};
    Uint32 count = 0;
    factory->EnumerateAdapters(kMinVer, count, nullptr);
    std::vector<GraphicsAdapterInfo> devices(count);
    if (count) factory->EnumerateAdapters(kMinVer, count, devices.data());

    std::vector<AdapterInfo> result;
    Microsoft::WRL::ComPtr<IDXGIFactory1> dxgi;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&dxgi))))
        throw std::runtime_error("DXGI enumeration failed");

    Uint32 id = 0;
    for (UINT index = 0;; ++index) {
        Microsoft::WRL::ComPtr<IDXGIAdapter1> adapter;
        const HRESULT hr = dxgi->EnumAdapters1(index, &adapter);
        if (hr == DXGI_ERROR_NOT_FOUND) break;
        if (FAILED(hr)) throw std::runtime_error("DXGI adapter lookup failed");
        if (FAILED(D3D12CreateDevice(adapter.Get(), D3D_FEATURE_LEVEL_11_0, __uuidof(ID3D12Device), nullptr)))
            continue;
        if (id >= count) break;
        AdapterInfo item{id, devices[id], 0, 0, {}};
        ++id;
        DXGI_ADAPTER_DESC1 desc{};
        if (FAILED(adapter->GetDesc1(&desc)) || (desc.Flags & DXGI_ADAPTER_FLAG_REMOTE)) continue;
        item.luid = (static_cast<uint64_t>(static_cast<uint32_t>(desc.AdapterLuid.HighPart)) << 32) | desc.AdapterLuid.LowPart;
        item.hardwareId = "dxgi:" + std::to_string(item.luid);
        if (item.info.Type == ADAPTER_TYPE_SOFTWARE || (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE)) {
            if (!allowSoftware) continue;
            item.info.Type = ADAPTER_TYPE_SOFTWARE;
            result.push_back(item);
            continue;
        }
        if (item.info.Type != ADAPTER_TYPE_DISCRETE && item.info.Type != ADAPTER_TYPE_INTEGRATED) continue;
        item.dedicatedVramBytes = desc.DedicatedVideoMemory
                                      ? static_cast<uint64_t>(desc.DedicatedVideoMemory)
                                      : (item.info.Memory.LocalMemory ? item.info.Memory.LocalMemory : item.info.Memory.UnifiedMemory);
        D3DKMT_OPENADAPTERFROMLUID opened{desc.AdapterLuid};
        if (D3DKMTOpenAdapterFromLuid(&opened) == 0) {
            D3DKMT_ADAPTERTYPE type{};
            D3DKMT_QUERYADAPTERINFO query{opened.hAdapter, KMTQAITYPE_ADAPTERTYPE, &type, sizeof(type)};
            const bool indirect = (D3DKMTQueryAdapterInfo(&query) == 0 && type.IndirectDisplayDevice);
            D3DKMT_CLOSEADAPTER close{opened.hAdapter};
            D3DKMTCloseAdapter(&close);
            if (indirect) continue;
        }
        result.push_back(item);
    }
    return result;
}

void createGraphicsDevice(const AdapterInfo &adapter, bool /*enableDebugLayer*/, GraphicsContext &out) {
    auto *factory = getFactory();
    EngineD3D12CreateInfo ci{};
    ci.GPUDescriptorHeapSize[0] = 128 * 1024;
    ci.GPUDescriptorHeapDynamicSize[0] = 32 * 1024;
    ci.AdapterId = adapter.id;
    ci.Features.DurationQueries = DEVICE_FEATURE_STATE_OPTIONAL;
    ci.Features.AsyncShaderCompilation = DEVICE_FEATURE_STATE_OPTIONAL;
    ci.NumAsyncShaderCompilationThreads = 4;
    ci.GraphicsAPIVersion = Version{11, 0};
    ci.Features.RayTracing = adapter.info.Type != ADAPTER_TYPE_SOFTWARE &&
                             adapter.info.Features.RayTracing != DEVICE_FEATURE_STATE_DISABLED
                                 ? DEVICE_FEATURE_STATE_ENABLED
                                 : DEVICE_FEATURE_STATE_DISABLED;
    const std::string dxcPath = (executablePath().parent_path() / "dxcompiler.dll").u8string();
    ci.pDxCompilerPath = dxcPath.c_str();

    factory->CreateDeviceAndContextsD3D12(ci, &out.device, &out.context);
    if (!out.device || !out.context) throw std::runtime_error("D3D12 device creation failed");
    if (out.device->GetAdapterInfo().Type == ADAPTER_TYPE_SOFTWARE && adapter.info.Type != ADAPTER_TYPE_SOFTWARE)
        throw std::runtime_error("Driver substituted WARP for a requested hardware adapter");
    RefCntAutoPtr<IRenderDeviceD3D12> native{out.device.RawPtr(), IID_RenderDeviceD3D12};
    if (!native) throw std::runtime_error("Missing D3D12 device");
    const auto id = native->GetD3D12Device()->GetAdapterLuid();
    const auto luid = (static_cast<uint64_t>(static_cast<uint32_t>(id.HighPart)) << 32) | id.LowPart;
    if (adapter.luid != luid) throw std::runtime_error("DXGI adapter changed during initialization");
    out.backendName = "D3D12";
}

void createWindowSwapChain(GraphicsContext &g, const NativeWindow &window) {
    auto *factory = getFactory();
    auto [w, h] = window.size();
    SwapChainDesc sc{};
    sc.BufferCount = 3;
    sc.Width = std::max(1u, w);
    sc.Height = std::max(1u, h);
    sc.ColorBufferFormat = TEX_FORMAT_BGRA8_UNORM;
    sc.DepthBufferFormat = TEX_FORMAT_D32_FLOAT;
    sc.Usage = SWAP_CHAIN_USAGE_RENDER_TARGET | SWAP_CHAIN_USAGE_COPY_SOURCE;
    factory->CreateSwapChainD3D12(g.device, g.context, sc, {}, window.nativeHandle(), &g.chain);
    if (!g.chain) throw std::runtime_error("Cannot create DX12 swap chain");
}

void presentWindowSwapChain(GraphicsContext &g, bool vsync) {
    if (g.chain) g.chain->Present(vsync ? 1 : 0);
}

const char *graphicsBackendLabel() { return "D3D12"; }

namespace {

struct ThreadAutoResetEvent {
    HANDLE handle = nullptr;
    ThreadAutoResetEvent() {
        handle = CreateEventW(nullptr, FALSE /* auto-reset */, FALSE, nullptr);
    }
    ~ThreadAutoResetEvent() {
        if (handle) CloseHandle(handle);
    }
    ThreadAutoResetEvent(const ThreadAutoResetEvent &) = delete;
    ThreadAutoResetEvent &operator=(const ThreadAutoResetEvent &) = delete;
};

LONG WINAPI renderUnhandledExceptionFilter(EXCEPTION_POINTERS *ep) {
    char msg[512]{};
    if (ep && ep->ExceptionRecord) {
        const DWORD code = ep->ExceptionRecord->ExceptionCode;
        void *addr = ep->ExceptionRecord->ExceptionAddress;
        char modName[260] = "<unknown>";
        unsigned long long offset = 0;
        HMODULE hMod = nullptr;
        if (addr && GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                                       reinterpret_cast<LPCWSTR>(addr), &hMod) && hMod) {
            offset = static_cast<unsigned long long>(reinterpret_cast<uintptr_t>(addr) - reinterpret_cast<uintptr_t>(hMod));
            wchar_t wpath[MAX_PATH]{};
            const DWORD n = GetModuleFileNameW(hMod, wpath, MAX_PATH);
            if (n > 0 && n < MAX_PATH) {
                const wchar_t *base = wpath;
                for (DWORD i = 0; i < n; ++i) {
                    if (wpath[i] == L'\\' || wpath[i] == L'/') base = wpath + i + 1;
                }
                WideCharToMultiByte(CP_UTF8, 0, base, -1, modName, static_cast<int>(sizeof(modName)), nullptr, nullptr);
            }
        }
        std::snprintf(msg, sizeof(msg), "Unhandled Win32 exception 0x%08lX at %s+0x%llX (addr=0x%p)",
                      static_cast<unsigned long>(code), modName, offset, addr);
    } else {
        std::snprintf(msg, sizeof(msg), "Unhandled Win32 exception (no exception record)");
    }
    logger().writeCrashSync(msg);
    return EXCEPTION_CONTINUE_SEARCH;
}

} // namespace

FenceWaitResult waitForFence(Diligent::IFence *fence, uint64_t value, uint32_t timeoutMs) {
    if (!fence) return FenceWaitResult::Completed;

    RefCntAutoPtr<IFenceD3D12> d3d12FenceIface{fence, IID_FenceD3D12};
    ID3D12Fence *rawFence = d3d12FenceIface ? d3d12FenceIface->GetD3D12Fence() : nullptr;

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
    if (!rawFence) {
        while (true) {
            const uint64_t completed = fence->GetCompletedValue();
            if (completed == UINT64_MAX) return FenceWaitResult::DeviceRemoved;
            if (completed >= value) return FenceWaitResult::Completed;
            if (std::chrono::steady_clock::now() >= deadline) return FenceWaitResult::Timeout;
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }
    }

    thread_local ThreadAutoResetEvent waitEvent;
    while (true) {
        const UINT64 completed = rawFence->GetCompletedValue();
        if (completed == UINT64_MAX) return FenceWaitResult::DeviceRemoved;
        if (completed >= value) return FenceWaitResult::Completed;

        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline) return FenceWaitResult::Timeout;
        const auto remMs = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
        const DWORD sliceMs = static_cast<DWORD>(std::clamp<long long>(remMs, 1, 250));

        if (!waitEvent.handle) {
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
            continue;
        }
        ResetEvent(waitEvent.handle);
        const HRESULT hr = rawFence->SetEventOnCompletion(value, waitEvent.handle);
        if (hr == DXGI_ERROR_DEVICE_REMOVED || hr == DXGI_ERROR_DEVICE_RESET || hr == DXGI_ERROR_DEVICE_HUNG)
            return FenceWaitResult::DeviceRemoved;
        if (FAILED(hr)) {
            const UINT64 recheck = rawFence->GetCompletedValue();
            if (recheck == UINT64_MAX) return FenceWaitResult::DeviceRemoved;
            if (recheck >= value) return FenceWaitResult::Completed;
            std::this_thread::sleep_for(std::chrono::milliseconds(1));
            continue;
        }
        const DWORD wr = WaitForSingleObject(waitEvent.handle, sliceMs);
        if (wr == WAIT_FAILED) return FenceWaitResult::DeviceRemoved;
    }
}

std::string driverVersion(IRenderDevice *device) {
    RefCntAutoPtr<IRenderDeviceD3D12> native{device, IID_RenderDeviceD3D12};
    Microsoft::WRL::ComPtr<IDXGIFactory4> factory;
    Microsoft::WRL::ComPtr<IDXGIAdapter> adapter;
    LARGE_INTEGER version{};
    if (!native || FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory))) ||
        FAILED(factory->EnumAdapterByLuid(native->GetD3D12Device()->GetAdapterLuid(), IID_PPV_ARGS(&adapter))) ||
        FAILED(adapter->CheckInterfaceSupport(__uuidof(IDXGIDevice), &version)))
        return "unknown";
    return std::to_string(HIWORD(version.HighPart)) + "." + std::to_string(LOWORD(version.HighPart)) + "." +
           std::to_string(HIWORD(version.LowPart)) + "." + std::to_string(LOWORD(version.LowPart));
}

std::string describeDeviceRemovedReason(Diligent::IRenderDevice *device) {
    if (!device) return {};
    RefCntAutoPtr<IRenderDeviceD3D12> d3d12Dev{device, IID_RenderDeviceD3D12};
    ID3D12Device *rawDev = d3d12Dev ? d3d12Dev->GetD3D12Device() : nullptr;
    if (!rawDev) return {};
    const HRESULT hr = rawDev->GetDeviceRemovedReason();
    const char *label = hr == S_OK                            ? "S_OK"
                      : hr == DXGI_ERROR_DEVICE_HUNG          ? "DXGI_ERROR_DEVICE_HUNG"
                      : hr == DXGI_ERROR_DEVICE_REMOVED       ? "DXGI_ERROR_DEVICE_REMOVED"
                      : hr == DXGI_ERROR_DEVICE_RESET         ? "DXGI_ERROR_DEVICE_RESET"
                      : hr == DXGI_ERROR_DRIVER_INTERNAL_ERROR ? "DXGI_ERROR_DRIVER_INTERNAL_ERROR"
                      : hr == DXGI_ERROR_INVALID_CALL         ? "DXGI_ERROR_INVALID_CALL"
                                                              : "UNKNOWN";
    char buf[96];
    std::snprintf(buf, sizeof(buf), "%s (0x%08lX)", label, static_cast<unsigned long>(hr));
    std::string result = std::string("GetDeviceRemovedReason HRESULT=") + buf;
    Microsoft::WRL::ComPtr<ID3D12InfoQueue> queue;
    if (SUCCEEDED(rawDev->QueryInterface(IID_PPV_ARGS(&queue)))) {
        const auto count = queue->GetNumStoredMessagesAllowedByRetrievalFilter();
        unsigned errors = 0;
        for (auto i = count; i > 0 && count - i < 64 && errors < 4; --i) {
            SIZE_T size = 0;
            if (FAILED(queue->GetMessage(i - 1, nullptr, &size)) || size < sizeof(D3D12_MESSAGE)) continue;
            std::vector<unsigned char> bytes(size);
            auto *msg = reinterpret_cast<D3D12_MESSAGE *>(bytes.data());
            if (SUCCEEDED(queue->GetMessage(i - 1, msg, &size)) && msg->Severity <= D3D12_MESSAGE_SEVERITY_ERROR) {
                result += " D3D12[" + std::to_string(msg->ID) + "]=" + msg->pDescription;
                ++errors;
            }
        }
    }
    return result;
}

void cleanupSharedFramebuffersOnExit() noexcept {}

void installCrashHandler() {
    SetUnhandledExceptionFilter(&renderUnhandledExceptionFilter);
}

// ---------------- SharedFramebuffer (Windows File Mapping) ----------------

void *SharedFramebuffer::map(const std::string &name, size_t totalBytes) {
    const std::wstring wname = utf8ToWide(name);
    const DWORD hi = static_cast<DWORD>(static_cast<uint64_t>(totalBytes) >> 32);
    const DWORD lo = static_cast<DWORD>(totalBytes & 0xFFFFFFFFull);
    HANDLE mapping = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, hi, lo, wname.c_str());
    if (!mapping) return nullptr;
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        CloseHandle(mapping);
        return nullptr;
    }

    void *view = MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, totalBytes);
    if (!view) {
        CloseHandle(mapping);
        return nullptr;
    }
    osHandle_ = mapping;
    return view;
}

void SharedFramebuffer::unmap() {
    UnmapViewOfFile(header_);
    CloseHandle(static_cast<HANDLE>(osHandle_));
}

// ---------------- TcpClient (Winsock2) ----------------

static bool socketFailure(const char *operation, int error) {
    logMsg(LogLevel::Error, "TCP ", operation, " failed, WSAGetLastError()=", error);
    return false;
}

bool createExclusiveFile(const fs::path &path) {
    const auto handle = CreateFileW(path.c_str(), GENERIC_WRITE, FILE_SHARE_READ, nullptr,
                                    CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (handle == INVALID_HANDLE_VALUE) return false;
    CloseHandle(handle);
    return true;
}

TcpClient::~TcpClient() { close(); }

bool TcpClient::connectLoopback(uint16_t port, int timeoutMs) {
    // WSAPoll(1) otherwise sleeps for a whole system timer interval (~16 ms)
    // when the viewport is quiet, stalling an independent high-rate camera.
    struct Resolution {
        Resolution() { timeBeginPeriod(1); }
        ~Resolution() { timeEndPeriod(1); }
    };
    static Resolution resolution;
    close();
    ensureWinsock();
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return socketFailure("socket", WSAGetLastError());

    int nodelay = 1;
    setsockopt(s, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char *>(&nodelay), sizeof(nodelay));
    DWORD tv = static_cast<DWORD>(std::max(100, timeoutMs));
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char *>(&tv), sizeof(tv));
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char *>(&tv), sizeof(tv));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);

    if (connect(s, reinterpret_cast<const sockaddr *>(&addr), sizeof(addr)) != 0) {
        socketFailure("connectLoopback", WSAGetLastError());
        closesocket(s);
        return false;
    }
    sock_ = static_cast<intptr_t>(s);
    return true;
}

void TcpClient::close() {
    if (sock_ != -1) {
        closesocket(static_cast<SOCKET>(sock_));
        sock_ = -1;
    }
}

bool TcpClient::isConnected() const { return sock_ != -1; }

int TcpClient::pollReadable(int timeoutMs) {
    if (sock_ == -1) return -1;
    WSAPOLLFD pfd{};
    pfd.fd = static_cast<SOCKET>(sock_);
    pfd.events = POLLRDNORM;
    const int r = WSAPoll(&pfd, 1, timeoutMs);
    if (r < 0) {
        socketFailure("poll", WSAGetLastError());
        return -1;
    }
    if (r == 0) return 0;
    if (pfd.revents & (POLLERR | POLLNVAL)) {
        int error = 0;
        int length = sizeof(error);
        getsockopt(pfd.fd, SOL_SOCKET, SO_ERROR, reinterpret_cast<char *>(&error), &length);
        socketFailure("poll", error ? error : WSAENOTSOCK);
        return -1;
    }
    return 1;
}

bool TcpClient::readExact(void *dst, size_t bytes, int timeoutMs) {
    if (sock_ == -1) return socketFailure("readExact", WSAENOTSOCK);
    auto *p = static_cast<char *>(dst);
    size_t got = 0;
    while (got < bytes) {
        const int ready = pollReadable(timeoutMs);
        if (ready < 0) return false;
        if (ready == 0) return socketFailure("readExact", WSAETIMEDOUT);
        const int n = recv(static_cast<SOCKET>(sock_), p + got, static_cast<int>(bytes - got), 0);
        if (n == 0) return false; // orderly EOF
        if (n < 0) return socketFailure("readExact", WSAGetLastError());
        got += static_cast<size_t>(n);
    }
    return true;
}

bool TcpClient::writeAll(const void *src, size_t bytes) {
    if (sock_ == -1) return socketFailure("writeAll", WSAENOTSOCK);
    const auto *p = static_cast<const char *>(src);
    size_t sent = 0;
    while (sent < bytes) {
        const int n = send(static_cast<SOCKET>(sock_), p + sent, static_cast<int>(bytes - sent), 0);
        if (n <= 0) return socketFailure("writeAll", WSAGetLastError());
        sent += static_cast<size_t>(n);
    }
    return true;
}

// ---------------- StdinEofWatcher ----------------

void StdinEofWatcher::waitForEof() {
    HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
    if (!input || input == INVALID_HANDLE_VALUE) return;
    char buf[64];
    DWORD count = 0;
    while (ReadFile(input, buf, sizeof(buf), &count, nullptr) && count != 0) {}
}

// ---------------- SystemMonitor (Windows PDH + Times) ----------------

struct SystemMonitor::Impl {
    std::mutex lock;
    std::condition_variable wake;
    bool stop = false;
    uint32_t intervalMs = 500;
    SystemLoad sample{};
    std::chrono::steady_clock::time_point sampled{};
    std::thread worker;

    static double pct(double x) { return std::round(std::clamp(x, 0.0, 100.0) * 10.0) / 10.0; }
    static uint64_t toTicks(FILETIME t) { return (static_cast<uint64_t>(t.dwHighDateTime) << 32) | t.dwLowDateTime; }

    Impl(uint64_t luid, uint32_t sampleIntervalMs)
        : intervalMs(std::clamp(sampleIntervalMs, 200u, 5000u)) {
        const uint32_t sleepMs = intervalMs;
        worker = std::thread([this, luid, sleepMs]() {
            PDH_HQUERY query{};
            PDH_HCOUNTER gpuCounter{}, cpuUtil{};
            wchar_t devTok[64];
            swprintf_s(devTok, L"_luid_0x%08x_0x%08x_", static_cast<unsigned>(luid >> 32), static_cast<unsigned>(luid));
            const std::wstring devKey(devTok);
            const std::wstring pidKey = L"pid_" + std::to_wstring(GetCurrentProcessId()) + L"_";
            if (PdhOpenQueryW(nullptr, 0, &query) == ERROR_SUCCESS) {
                PdhAddEnglishCounterW(query, LR"(\GPU Engine(*)\Utilization Percentage)", 0, &gpuCounter);
                PdhAddEnglishCounterW(query, LR"(\Processor Information(_Total)\% Processor Utility)", 0, &cpuUtil);
                PdhCollectQueryData(query);
            }
            Microsoft::WRL::ComPtr<IDXGIAdapter3> adapter3;
            {
                Microsoft::WRL::ComPtr<IDXGIFactory1> dxgi;
                if (SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(&dxgi)))) {
                    for (UINT idx = 0;; ++idx) {
                        Microsoft::WRL::ComPtr<IDXGIAdapter1> ad;
                        if (dxgi->EnumAdapters1(idx, &ad) == DXGI_ERROR_NOT_FOUND) break;
                        DXGI_ADAPTER_DESC1 desc{};
                        if (FAILED(ad->GetDesc1(&desc))) continue;
                        const uint64_t adLuid = (static_cast<uint64_t>(static_cast<uint32_t>(desc.AdapterLuid.HighPart)) << 32) | desc.AdapterLuid.LowPart;
                        if (adLuid == luid) {
                            ad.As(&adapter3);
                            break;
                        }
                    }
                }
            }
            struct T { uint64_t total = 0, idle = 0, proc = 0, cycles = 0; };
            auto readCpu = []() -> T {
                FILETIME id{}, k{}, u{}, s{}, e{}, pk{}, pu{};
                if (!GetSystemTimes(&id, &k, &u) || !GetProcessTimes(GetCurrentProcess(), &s, &e, &pk, &pu)) return {};
                ULONG64 cyc = 0;
                QueryProcessCycleTime(GetCurrentProcess(), &cyc);
                return {toTicks(k) + toTicks(u), toTicks(id), toTicks(pk) + toTicks(pu), cyc};
            };
            T prev = readCpu();
            T hist[4] = {prev, prev, prev, prev};
            unsigned cur = 0;
            for (;;) {
                std::unique_lock g(lock);
                if (wake.wait_for(g, std::chrono::milliseconds(sleepMs), [this] { return stop; })) break;
                g.unlock();
                SystemLoad next{};
                const T now = readCpu();
                if (prev.total && now.total > prev.total && now.proc >= prev.proc) {
                    const T first = hist[cur].total ? hist[cur] : prev;
                    const double scale = 100.0 / static_cast<double>(now.total - first.total);
                    next.processCpu = pct((now.proc - first.proc) * scale);
                    next.cpuBelowResolution = (next.processCpu == 0.0) && (now.proc > first.proc || now.cycles > first.cycles);
                    next.totalCpu = pct(100.0 - (now.idle - first.idle) * scale);
                }
                hist[cur] = now;
                cur = (cur + 1) % 4;
                prev = now;
                if (query && PdhCollectQueryData(query) == ERROR_SUCCESS) {
                    PDH_FMT_COUNTERVALUE v{};
                    if (cpuUtil && PdhGetFormattedCounterValue(cpuUtil, PDH_FMT_DOUBLE, nullptr, &v) == ERROR_SUCCESS &&
                        v.CStatus <= PDH_CSTATUS_NEW_DATA)
                        next.totalCpu = pct(v.doubleValue);
                    DWORD bytes = 0, count = 0;
                    if (gpuCounter && PdhGetFormattedCounterArrayW(gpuCounter, PDH_FMT_DOUBLE, &bytes, &count, nullptr) == PDH_MORE_DATA) {
                        std::vector<PDH_FMT_COUNTERVALUE_ITEM_W> items(bytes / sizeof(PDH_FMT_COUNTERVALUE_ITEM_W) + 1);
                        if (PdhGetFormattedCounterArrayW(gpuCounter, PDH_FMT_DOUBLE, &bytes, &count, items.data()) == ERROR_SUCCESS) {
                            std::map<std::wstring, double> all, own;
                            for (DWORD i = 0; i < count; ++i) {
                                const auto &it = items[i];
                                if (it.FmtValue.CStatus > PDH_CSTATUS_NEW_DATA || !it.szName) continue;
                                std::wstring key(it.szName);
                                std::transform(key.begin(), key.end(), key.begin(), [](wchar_t c) { return std::towlower(c); });
                                const auto pos = key.find(devKey);
                                if (pos == std::wstring::npos) continue;
                                const auto eng = key.substr(pos, key.find(L"_engtype_", pos) - pos);
                                all[eng] += it.FmtValue.doubleValue;
                                if (key.rfind(pidKey, 0) == 0) own[eng] += it.FmtValue.doubleValue;
                            }
                            for (auto &kv : all) next.totalGpu = std::max(next.totalGpu, pct(kv.second));
                            for (auto &kv : own) next.processGpu = std::max(next.processGpu, pct(kv.second));
                        }
                    }
                }
                if (adapter3) {
                    DXGI_QUERY_VIDEO_MEMORY_INFO memInfo{};
                    if (SUCCEEDED(adapter3->QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &memInfo))) {
                        if (memInfo.Budget == 0 && memInfo.CurrentUsage == 0) {
                            DXGI_QUERY_VIDEO_MEMORY_INFO nonLocal{};
                            if (SUCCEEDED(adapter3->QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_NON_LOCAL, &nonLocal)))
                                memInfo = nonLocal;
                        }
                        next.vramUsedMb = std::round((static_cast<double>(memInfo.CurrentUsage) / (1024.0 * 1024.0)) * 10.0) / 10.0;
                    }
                }
                g.lock();
                sample = next;
                sampled = std::chrono::steady_clock::now();
            }
            if (query) PdhCloseQuery(query);
        });
    }
    ~Impl() {
        { std::lock_guard g(lock); stop = true; }
        wake.notify_one();
        if (worker.joinable()) worker.join();
    }
};

SystemMonitor::SystemMonitor(uint64_t luid, uint32_t intervalMs) : impl_(std::make_unique<Impl>(luid, intervalMs)) {}
SystemMonitor::~SystemMonitor() = default;
SystemLoad SystemMonitor::read() {
    std::lock_guard g(impl_->lock);
    const auto age = std::chrono::steady_clock::now() - impl_->sampled;
    const auto expire = std::chrono::milliseconds(impl_->intervalMs * 4u + 1500u);
    const auto staleThreshold = std::chrono::milliseconds(impl_->intervalMs * 2u + 500u);
    if (impl_->sampled == std::chrono::steady_clock::time_point{} || age > expire) return {};
    auto v = impl_->sample;
    v.stale = age > staleThreshold;
    return v;
}

// ---------------- FramePacer ----------------

struct FramePacer::Impl {
    Clock::time_point deadline{};
    HANDLE timer = CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
    ~Impl() { if (timer) CloseHandle(timer); }
};

FramePacer::FramePacer() : impl_(std::make_unique<Impl>()) {}
FramePacer::~FramePacer() = default;
void FramePacer::reset() { impl_->deadline = {}; }

void FramePacer::wait(Clock::time_point frameStart, int targetFps) {
    if (targetFps <= 0) {
        impl_->deadline = {};
        return;
    }
    const auto period = std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double>(1.0 / targetFps));
    if (impl_->deadline == Clock::time_point{} ||
        frameStart > impl_->deadline + period * 2 ||
        impl_->deadline > frameStart + period * 2) {
        impl_->deadline = frameStart;
    }
    impl_->deadline += period;

    auto now = Clock::now();
    if (now >= impl_->deadline) {
        // Caught behind a slow frame: re-anchor cleanly so we don't burst-speedup subsequent frames.
        if (now - impl_->deadline > period) impl_->deadline = now;
        return;
    }

    // Sleep via high-resolution waitable timer until ~1.2 ms before deadline, then spin tightly
    // to eliminate Windows scheduler wake jitter (< 0.15 ms P99 jitter on 60/75/120/144/165 Hz).
    constexpr auto kSpinMargin = std::chrono::microseconds(1200);
    if (impl_->deadline - now > kSpinMargin) {
        const auto sleepDur = (impl_->deadline - now) - kSpinMargin;
        LARGE_INTEGER delay{};
        delay.QuadPart = -std::chrono::duration_cast<std::chrono::nanoseconds>(sleepDur).count() / 100;
        if (delay.QuadPart < 0) {
            if (impl_->timer && SetWaitableTimer(impl_->timer, &delay, 0, nullptr, nullptr, FALSE))
                WaitForSingleObject(impl_->timer, 100);
            else
                std::this_thread::sleep_until(impl_->deadline - kSpinMargin);
        }
    }
    while (Clock::now() < impl_->deadline) {
        YieldProcessor();
    }
}

// ---------------- OS Utilities ----------------

std::filesystem::path executablePath() {
    std::wstring buf(32768, L'\0');
    const DWORD n = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
    if (!n || n >= buf.size()) throw std::runtime_error("Cannot resolve executable path");
    buf.resize(n);
    return fs::path(buf);
}

uint32_t processId() { return static_cast<uint32_t>(GetCurrentProcessId()); }

void localTime(std::time_t tt, std::tm &out) { localtime_s(&out, &tt); }

std::vector<std::filesystem::path> candidateCjkFonts() {
    std::vector<fs::path> result;
    wchar_t winDir[MAX_PATH]{};
    if (GetWindowsDirectoryW(winDir, MAX_PATH) > 0) {
        result.emplace_back(fs::path(winDir) / L"Fonts" / L"msyh.ttc");
        result.emplace_back(fs::path(winDir) / L"Fonts" / L"simhei.ttf");
    }
    return result;
}

} // namespace render::platform
