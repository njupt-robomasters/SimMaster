#include "platform.hpp"
#include "logger.hpp"

// Match Diligent's Vulkan dispatch table instead of declaring the pointers as functions.
#include "ThirdParty/volk/volk.h"
#include "Graphics/GraphicsEngineVulkan/interface/EngineFactoryVk.h"
#include "Graphics/GraphicsEngineVulkan/interface/RenderDeviceVk.h"

#include <arpa/inet.h>
#include <cerrno>
#include <ctime>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sched.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>
#include <xcb/xcb.h>

#include <imgui.h>
#include <algorithm>
#include <cmath>
#include <condition_variable>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <memory>
#include <mutex>
#include <sstream>
#include <stdexcept>
#include <thread>

using namespace Diligent;
namespace fs = std::filesystem;

namespace render::platform {

std::vector<std::string> commandLine(int argc, char **argv) {
    return {argv, argv + argc};
}

namespace {

template <class T> auto xcbReply(T *p) { return std::unique_ptr<T, decltype(&std::free)>{p, &std::free}; }

xcb_atom_t internAtom(xcb_connection_t *c, const char *name) {
    auto r = xcbReply(xcb_intern_atom_reply(c, xcb_intern_atom(c, 0, std::strlen(name), name), nullptr));
    if (!r) throw std::runtime_error("XCB atom lookup failed");
    return r->atom;
}

void DILIGENT_CALL_TYPE diligentMessageCallback(DEBUG_MESSAGE_SEVERITY severity, const Char *message,
                                                const Char *, const Char *, int) {
    const LogLevel lvl = severity >= DEBUG_MESSAGE_SEVERITY_ERROR       ? LogLevel::Error
                       : severity >= DEBUG_MESSAGE_SEVERITY_WARNING     ? LogLevel::Warn
                                                                        : LogLevel::Debug;
    logMsg(lvl, severity >= DEBUG_MESSAGE_SEVERITY_FATAL_ERROR ? "[FATAL][Diligent] " : "[Diligent] ", message ? message : "");
}

IEngineFactoryVk *getFactory() {
    auto *factory = GetEngineFactoryVk();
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

} // namespace

// ---------------- NativeWindow (XCB) ----------------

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
    unsigned deleteEvent = 0, protocols = 0;
    unsigned currentWidth = 0, currentHeight = 0;
    bool mapped = true;
    bool hiddenAtStartup = false;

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
            const float ux = x * uiScaleX, uy = y * uiScaleY;
            auto inside = [&](const UiRect &r) { return ux >= r.left && ux < r.right && uy >= r.top && uy < r.bottom; };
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

    void cancel() {
        if (buttons && ui) {
            ImGui::GetIO().AddMouseButtonEvent(0, false);
            ImGui::GetIO().AddMouseButtonEvent(1, false);
        }
        buttons = 0;
        capturedByUi = false;
        keys = {};
        modifiers = 0;
        wheelRemainder = 0.f;
    }
};

NativeWindow::NativeWindow(unsigned width, unsigned height, bool noActivate, bool hidden, bool /*adaptiveDefault*/)
    : impl_(std::make_unique<Impl>()) {
    int screen = 0;
    auto *c = xcb_connect(nullptr, &screen);
    if (xcb_connection_has_error(c)) {
        xcb_disconnect(c);
        throw std::runtime_error("Cannot connect to X11. Check DISPLAY.");
    }
    auto screens = xcb_setup_roots_iterator(xcb_get_setup(c));
    for (int i = 0; i < screen; ++i) xcb_screen_next(&screens);
    const auto id = xcb_generate_id(c);
    const unsigned mask = XCB_EVENT_MASK_KEY_PRESS | XCB_EVENT_MASK_KEY_RELEASE | XCB_EVENT_MASK_POINTER_MOTION |
                          XCB_EVENT_MASK_BUTTON_PRESS | XCB_EVENT_MASK_BUTTON_RELEASE |
                          XCB_EVENT_MASK_FOCUS_CHANGE | XCB_EVENT_MASK_STRUCTURE_NOTIFY;
    auto err = xcbReply(xcb_request_check(
        c, xcb_create_window_checked(c, XCB_COPY_FROM_PARENT, id, screens.data->root, 0, 0,
                                     static_cast<uint16_t>(width), static_cast<uint16_t>(height), 0,
                                     XCB_WINDOW_CLASS_INPUT_OUTPUT, screens.data->root_visual, XCB_CW_EVENT_MASK, &mask)));
    if (err) {
        xcb_disconnect(c);
        throw std::runtime_error("XCB window creation failed");
    }
    impl_->native.pXCBConnection = c;
    impl_->native.WindowId = id;
    impl_->protocols = internAtom(c, "WM_PROTOCOLS");
    impl_->deleteEvent = internAtom(c, "WM_DELETE_WINDOW");
    xcb_change_property(c, XCB_PROP_MODE_REPLACE, id, impl_->protocols, XCB_ATOM_ATOM, 32, 1, &impl_->deleteEvent);
    if (noActivate) {
        auto state = internAtom(c, "_NET_WM_STATE");
        auto below = internAtom(c, "_NET_WM_STATE_BELOW");
        xcb_change_property(c, XCB_PROP_MODE_REPLACE, id, state, XCB_ATOM_ATOM, 32, 1, &below);
        uint32_t hints[9] = {1, 0};
        xcb_change_property(c, XCB_PROP_MODE_REPLACE, id, XCB_ATOM_WM_HINTS, XCB_ATOM_WM_HINTS, 32, 9, hints);
    }
    impl_->hiddenAtStartup = hidden;
    if (!hidden) xcb_map_window(c, id);
    xcb_flush(c);
    impl_->currentWidth = width;
    impl_->currentHeight = height;
}

NativeWindow::~NativeWindow() {
    if (!impl_) return;
    auto *c = static_cast<xcb_connection_t *>(impl_->native.pXCBConnection);
    if (c) {
        xcb_destroy_window(c, impl_->native.WindowId);
        xcb_disconnect(c);
    }
}

bool NativeWindow::poll() {
    auto *c = static_cast<xcb_connection_t *>(impl_->native.pXCBConnection);
    while (auto ev = xcbReply(xcb_poll_for_event(c))) {
        const uint8_t type = ev->response_type & 0x7f;
        switch (type) {
        case XCB_CLIENT_MESSAGE: {
            auto *msg = reinterpret_cast<const xcb_client_message_event_t *>(ev.get());
            if (msg->type == impl_->protocols && msg->data.data32[0] == impl_->deleteEvent) return false;
            break;
        }
        case XCB_FOCUS_OUT:
            if (impl_->ui) ImGui::GetIO().AddKeyEvent(ImGuiMod_Ctrl, false);
            impl_->cancel();
            break;
        case XCB_BUTTON_PRESS:
        case XCB_BUTTON_RELEASE: {
            auto *e = reinterpret_cast<const xcb_button_press_event_t *>(ev.get());
            if (type == XCB_BUTTON_PRESS) {
                if (e->detail == 4) impl_->wheel(1);
                if (e->detail == 5) impl_->wheel(-1);
            }
            if (e->detail == 1 || e->detail == 3)
                impl_->button(e->detail == 3, type == XCB_BUTTON_PRESS, e->event_x, e->event_y);
            break;
        }
        case XCB_MOTION_NOTIFY: {
            auto *e = reinterpret_cast<const xcb_motion_notify_event_t *>(ev.get());
            if (!impl_->buttons || (e->state & (XCB_BUTTON_MASK_1 | XCB_BUTTON_MASK_3)))
                impl_->pointer(e->event_x, e->event_y);
            break;
        }
        case XCB_KEY_PRESS:
        case XCB_KEY_RELEASE: {
            const auto key = reinterpret_cast<const xcb_key_press_event_t *>(ev.get())->detail;
            auto km = xcbReply(xcb_get_keyboard_mapping_reply(c, xcb_get_keyboard_mapping(c, key, 1), nullptr));
            if (km) {
                const auto sym = *xcb_get_keyboard_mapping_keysyms(km.get());
                const bool down = (type == XCB_KEY_PRESS);
                const ImGuiKey editKey = (sym == 0xff0d || sym == 0xff8d) ? ImGuiKey_Enter
                                       : sym == 0xff08 ? ImGuiKey_Backspace
                                       : sym == 0xffff ? ImGuiKey_Delete
                                       : sym == 0xff51 ? ImGuiKey_LeftArrow
                                       : sym == 0xff53 ? ImGuiKey_RightArrow
                                       : sym == 0xff1b ? ImGuiKey_Escape
                                                       : ImGuiKey_None;
                const int digit = ((sym >= '0' && sym <= '9') || sym == '-' || sym == '.') ? static_cast<int>(sym) : 0;
                if (editImGuiNumber(impl_->ui, digit, editKey, down)) break;
                if (sym == 0xff1b && down) return false;
                if (sym == 'w') impl_->keys.w = down;
                if (sym == 'a') impl_->keys.a = down;
                if (sym == 's') impl_->keys.s = down;
                if (sym == 'd') impl_->keys.d = down;
                if (sym >= 0xffe1 && sym <= 0xffe4) {
                    const unsigned bit = 1u << (sym - 0xffe1);
                    impl_->modifiers = down ? (impl_->modifiers | bit) : (impl_->modifiers & ~bit);
                    impl_->keys.rise = (impl_->modifiers & 3u) != 0;
                    impl_->keys.descend = (impl_->modifiers & 12u) != 0;
                    if (impl_->ui) ImGui::GetIO().AddKeyEvent(ImGuiMod_Ctrl, impl_->keys.descend);
                }
                if (down && sym == 'h') impl_->keys.toggleHud = true;
            }
            break;
        }
        case XCB_CONFIGURE_NOTIFY: {
            auto *cfg = reinterpret_cast<const xcb_configure_notify_event_t *>(ev.get());
            impl_->currentWidth = cfg->width;
            impl_->currentHeight = cfg->height;
            break;
        }
        case XCB_UNMAP_NOTIFY: impl_->mapped = false; break;
        case XCB_MAP_NOTIFY: impl_->mapped = true; break;
        }
    }
    if (xcb_connection_has_error(c)) throw std::runtime_error("Lost X11 display connection");
    return true;
}

void NativeWindow::showAfterFirstFrame(bool) {
    if (!impl_->hiddenAtStartup) return;
    auto *c = static_cast<xcb_connection_t *>(impl_->native.pXCBConnection);
    xcb_map_window(c, impl_->native.WindowId);
    xcb_flush(c);
    impl_->hiddenAtStartup = false;
}

InputState NativeWindow::consumeInput() {
    auto out = impl_->keys;
    impl_->keys.wheel = 0;
    impl_->keys.dx = impl_->keys.dy = 0;
    impl_->keys.toggleHud = false;
    return out;
}

std::pair<unsigned, unsigned> NativeWindow::size() const {
    if (!impl_->mapped) return {0, 0};
    return {impl_->currentWidth, impl_->currentHeight};
}

float NativeWindow::dpiScale() const {
    return std::clamp(static_cast<float>(size().second) / 1080.f, 1.f, 2.5f);
}

double NativeWindow::displayRefreshHz() { return 60.0; }

void NativeWindow::setTitle(const std::string &text) {
    auto *c = static_cast<xcb_connection_t *>(impl_->native.pXCBConnection);
    xcb_change_property(c, XCB_PROP_MODE_REPLACE, impl_->native.WindowId, XCB_ATOM_WM_NAME,
                        XCB_ATOM_STRING, 8, static_cast<uint32_t>(text.size()), text.data());
    xcb_flush(c);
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

// ---------------- Graphics Backend (Vulkan) ----------------

namespace {
std::string deviceId(VkPhysicalDevice gpu, PFN_vkGetPhysicalDeviceProperties2 query) {
    VkPhysicalDeviceIDProperties id{};
    id.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_ID_PROPERTIES;
    VkPhysicalDeviceProperties2 properties{};
    properties.sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2;
    properties.pNext = &id;
    query(gpu, &properties);
    constexpr char hex[] = "0123456789abcdef";
    std::string result = "vulkan:";
    for (const auto b : id.deviceUUID) {
        result.push_back(hex[b >> 4]);
        result.push_back(hex[b & 15]);
    }
    return result;
}

// Diligent uses vkEnumeratePhysicalDevices order, but only exposes vendor/device
// IDs on its public descriptor. Query the same order without changing Volk's
// global dispatch table. Recheck the UUID on the actual device after opening.
std::vector<std::string> deviceIds() {
    if (volkInitialize() != VK_SUCCESS)
        throw std::runtime_error("Vulkan loader unavailable (libvulkan.so.1)");
    VkApplicationInfo app{};
    app.sType = VK_STRUCTURE_TYPE_APPLICATION_INFO;
    app.apiVersion = VK_API_VERSION_1_1;
    VkInstanceCreateInfo create{};
    create.sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO;
    create.pApplicationInfo = &app;
    VkInstance instance{};
    if (vkCreateInstance(&create, nullptr, &instance) != VK_SUCCESS)
        throw std::runtime_error("No compatible Vulkan ICD (Vulkan 1.1 required)");
    const auto destroy = reinterpret_cast<PFN_vkDestroyInstance>(vkGetInstanceProcAddr(instance, "vkDestroyInstance"));
    const auto enumerate = reinterpret_cast<PFN_vkEnumeratePhysicalDevices>(vkGetInstanceProcAddr(instance, "vkEnumeratePhysicalDevices"));
    const auto query = reinterpret_cast<PFN_vkGetPhysicalDeviceProperties2>(vkGetInstanceProcAddr(instance, "vkGetPhysicalDeviceProperties2"));
    uint32_t count = 0;
    if (!enumerate || enumerate(instance, &count, nullptr) != VK_SUCCESS || !count) {
        destroy(instance, nullptr);
        throw std::runtime_error("No hardware Vulkan driver detected (no Vulkan ICD devices)");
    }
    std::vector<VkPhysicalDevice> devices(count);
    std::vector<std::string> ids;
    if (enumerate && query && enumerate(instance, &count, devices.data()) == VK_SUCCESS && count == devices.size())
        for (auto gpu : devices) ids.push_back(deviceId(gpu, query));
    destroy(instance, nullptr);
    if (ids.size() != devices.size()) throw std::runtime_error("Vulkan device UUIDs unavailable");
    return ids;
}
} // namespace

std::vector<AdapterInfo> enumerateAdapters(bool /*enableDebugLayer*/, bool allowSoftware) {
    const auto ids = deviceIds();
    auto *factory = getFactory();
    constexpr Version kMinVer{1, 1};
    Uint32 count = 0;
    factory->EnumerateAdapters(kMinVer, count, nullptr);
    std::vector<GraphicsAdapterInfo> devices(count);
    if (count) factory->EnumerateAdapters(kMinVer, count, devices.data());
    if (ids.size() != count) throw std::runtime_error("Vulkan devices changed during enumeration");
    std::vector<AdapterInfo> result;
    for (Uint32 i = 0; i < count; ++i) {
        if (devices[i].Type == ADAPTER_TYPE_DISCRETE || devices[i].Type == ADAPTER_TYPE_INTEGRATED ||
            (allowSoftware && devices[i].Type == ADAPTER_TYPE_SOFTWARE)) {
            const uint64_t vram = devices[i].Memory.LocalMemory ? devices[i].Memory.LocalMemory : devices[i].Memory.UnifiedMemory;
            result.push_back({i, devices[i], 0, vram, ids.at(i)});
        }
    }
    if (result.empty()) {
        std::string description;
        for (const auto &d : devices) description += " " + std::string(d.Description);
        throw std::runtime_error("No hardware Vulkan driver detected (software or unsupported devices:" + description + ")");
    }
    return result;
}

void createGraphicsDevice(const AdapterInfo &adapter, bool /*enableDebugLayer*/, GraphicsContext &out) {
    auto *factory = getFactory();
    // Diligent can also negotiate a lower physical-device version than the requested instance.
    for (Uint32 minor : {3u, 2u, 1u}) {
        EngineVkCreateInfo ci{};
        ci.AdapterId = adapter.id;
        ci.Features.DurationQueries = DEVICE_FEATURE_STATE_OPTIONAL;
        ci.Features.AsyncShaderCompilation = DEVICE_FEATURE_STATE_OPTIONAL;
        ci.NumAsyncShaderCompilationThreads = 4;
        ci.GraphicsAPIVersion = Version{1, minor};
        const bool tryRays = minor == 3 && adapter.info.Type != ADAPTER_TYPE_SOFTWARE &&
                             (adapter.info.RayTracing.CapFlags & RAY_TRACING_CAP_FLAG_INLINE_RAY_TRACING);
        ci.Features.RayTracing = tryRays ? DEVICE_FEATURE_STATE_OPTIONAL : DEVICE_FEATURE_STATE_DISABLED;
        GraphicsContext candidate;
        try {
            factory->CreateDeviceAndContextsVk(ci, &candidate.device, &candidate.context);
            if (!candidate.device || !candidate.context) throw std::runtime_error("device creation failed");
            const auto version = candidate.device->GetDeviceInfo().APIVersion;
            if (version < Version{1, 1}) throw std::runtime_error("Vulkan 1.1 required");
            logMsg(LogLevel::Info, "Vulkan ", version.Major, ".", version.Minor,
                   candidate.supportsInlineRays() ? " inline RayQuery" : " raster PBR");
            RefCntAutoPtr<IRenderDeviceVk> native{candidate.device.RawPtr(), IID_RenderDeviceVk};
            if (!native || !vkGetPhysicalDeviceProperties2 ||
                deviceId(native->GetVkPhysicalDevice(), vkGetPhysicalDeviceProperties2) != adapter.hardwareId)
                throw std::runtime_error("Vulkan device changed during initialization");
            candidate.backendName = "Vulkan";
            out = std::move(candidate);
            return;
        } catch (const std::exception &error) {
            logMsg(LogLevel::Warn, "Vulkan 1.", minor, " initialization: ", error.what());
        }
    }
    throw std::runtime_error("Vulkan initialization failed for versions 1.3, 1.2 and 1.1");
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
    factory->CreateSwapChainVk(g.device, g.context, sc, window.nativeHandle(), &g.chain);
    if (!g.chain) throw std::runtime_error("Cannot create Vulkan swap chain");
}

void presentWindowSwapChain(GraphicsContext &g, bool vsync) {
    if (g.chain) g.chain->Present(vsync ? 1 : 0);
}

std::string driverVersion(IRenderDevice *device) {
    RefCntAutoPtr<IRenderDeviceVk> native{device, IID_RenderDeviceVk};
    if (!native) return "unknown";
    VkPhysicalDeviceProperties props{};
    vkGetPhysicalDeviceProperties(native->GetVkPhysicalDevice(), &props);
    return std::to_string(props.driverVersion);
}

const char *graphicsBackendLabel() { return "Vulkan"; }

FenceWaitResult waitForFence(Diligent::IFence *fence, uint64_t value, uint32_t timeoutMs) {
    if (!fence) return FenceWaitResult::Completed;
    constexpr auto kPollStep = std::chrono::microseconds(500);
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
    while (true) {
        const uint64_t completed = fence->GetCompletedValue();
        if (completed == UINT64_MAX) return FenceWaitResult::DeviceRemoved;
        if (completed >= value) return FenceWaitResult::Completed;
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline) return FenceWaitResult::Timeout;
        const auto remaining = deadline - now;
        if (remaining < kPollStep) std::this_thread::sleep_for(remaining);
        else std::this_thread::sleep_for(kPollStep);
    }
}

std::string describeDeviceRemovedReason(Diligent::IRenderDevice *) { return {}; }

void installCrashHandler() {}

// ---------------- TcpClient (POSIX sockets) ----------------

static bool socketFailure(const char *operation, int error) {
    logMsg(LogLevel::Error, "TCP ", operation, " failed, errno=", error);
    return false;
}

bool createExclusiveFile(const fs::path &path) {
    const int fd = ::open(path.c_str(), O_CREAT | O_WRONLY | O_EXCL, 0644);
    if (fd < 0) return false;
    ::close(fd);
    return true;
}

TcpClient::~TcpClient() { close(); }

bool TcpClient::connectLoopback(uint16_t port, int timeoutMs) {
    close();
    const int s = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s < 0) return socketFailure("socket", errno);
    int nodelay = 1;
    setsockopt(s, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
    timeval tv{timeoutMs / 1000, (timeoutMs % 1000) * 1000};
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (::connect(s, reinterpret_cast<const sockaddr *>(&addr), sizeof(addr)) != 0) {
        socketFailure("connectLoopback", errno);
        ::close(s);
        return false;
    }
    sock_ = static_cast<intptr_t>(s);
    return true;
}

void TcpClient::close() {
    if (sock_ != -1) {
        ::close(static_cast<int>(sock_));
        sock_ = -1;
    }
}

bool TcpClient::isConnected() const { return sock_ != -1; }

int TcpClient::pollReadable(int timeoutMs) {
    if (sock_ == -1) return -1;
    pollfd pfd{};
    pfd.fd = static_cast<int>(sock_);
    pfd.events = POLLIN;
    const int r = ::poll(&pfd, 1, timeoutMs);
    if (r < 0) {
        socketFailure("poll", errno);
        return -1;
    }
    if (r == 0) return 0;
    if (pfd.revents & (POLLERR | POLLNVAL)) {
        int error = 0;
        socklen_t length = sizeof(error);
        getsockopt(pfd.fd, SOL_SOCKET, SO_ERROR, &error, &length);
        socketFailure("poll", error ? error : EBADF);
        return -1;
    }
    return 1;
}

bool TcpClient::readExact(void *dst, size_t bytes, int timeoutMs) {
    if (sock_ == -1) return socketFailure("readExact", EBADF);
    auto *p = static_cast<char *>(dst);
    size_t got = 0;
    while (got < bytes) {
        const int ready = pollReadable(timeoutMs);
        if (ready < 0) return false;
        if (ready == 0) return socketFailure("readExact", ETIMEDOUT);
        const ssize_t n = ::recv(static_cast<int>(sock_), p + got, bytes - got, 0);
        if (n == 0) return false; // orderly EOF
        if (n < 0) return socketFailure("readExact", errno);
        got += static_cast<size_t>(n);
    }
    return true;
}

bool TcpClient::writeAll(const void *src, size_t bytes) {
    if (sock_ == -1) return socketFailure("writeAll", EBADF);
    const auto *p = static_cast<const char *>(src);
    size_t sent = 0;
    while (sent < bytes) {
        const ssize_t n = ::send(static_cast<int>(sock_), p + sent, bytes - sent, MSG_NOSIGNAL);
        if (n <= 0) return socketFailure("writeAll", errno);
        sent += static_cast<size_t>(n);
    }
    return true;
}

// ---------------- SystemMonitor (Linux /proc) ----------------

struct SystemMonitor::Impl {
    std::mutex lock;
    std::condition_variable wake;
    bool stop = false;
    uint32_t intervalMs = 500;
    SystemLoad sample{};
    std::chrono::steady_clock::time_point sampled{};
    std::thread worker;

    static double pct(double x) { return std::round(std::clamp(x, 0.0, 100.0) * 10.0) / 10.0; }

    Impl(uint64_t, uint32_t sampleIntervalMs)
        : intervalMs(std::clamp(sampleIntervalMs, 200u, 5000u)) {
        const uint32_t sleepMs = intervalMs;
        worker = std::thread([this, sleepMs]() {
            struct T { uint64_t total = 0, idle = 0, proc = 0; };
            auto readCpu = []() -> T {
                std::ifstream sys("/proc/stat"), self("/proc/self/stat");
                std::string line, name;
                uint64_t u = 0, ni = 0, k = 0, id = 0, w = 0, ir = 0, s = 0, st = 0;
                if (!(sys >> name >> u >> ni >> k >> id >> w >> ir >> s >> st) || !std::getline(self, line)) return {};
                const auto end = line.rfind(')');
                if (end == std::string::npos) return {};
                std::istringstream proc(line.substr(end + 1));
                for (int f = 3; f < 14; ++f) proc >> name;
                uint64_t ut = 0, stt = 0;
                if (!(proc >> ut >> stt)) return {};
                return {u + ni + k + id + w + ir + s + st, id + w, ut + stt};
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
                    next.totalCpu = pct(100.0 - (now.idle - first.idle) * scale);
                }
                hist[cur] = now;
                cur = (cur + 1) % 4;
                prev = now;
                g.lock();
                sample = next;
                sampled = std::chrono::steady_clock::now();
            }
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
        if (now - impl_->deadline > period) impl_->deadline = now;
        return;
    }

    constexpr auto kSpinMargin = std::chrono::microseconds(800);
    if (impl_->deadline - now > kSpinMargin) {
        const auto sleepDur = (impl_->deadline - now) - kSpinMargin;
        struct timespec ts{};
        if (clock_gettime(CLOCK_MONOTONIC, &ts) == 0) {
            const int64_t addNs = std::chrono::duration_cast<std::chrono::nanoseconds>(sleepDur).count();
            int64_t totalNs = static_cast<int64_t>(ts.tv_nsec) + addNs;
            ts.tv_sec += static_cast<time_t>(totalNs / 1000000000LL);
            ts.tv_nsec = static_cast<long>(totalNs % 1000000000LL);
            while (clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &ts, nullptr) == EINTR) {}
        } else {
            std::this_thread::sleep_until(impl_->deadline - kSpinMargin);
        }
    }
    while (Clock::now() < impl_->deadline) {
        sched_yield();
    }
}

// ---------------- OS Utilities ----------------

std::filesystem::path executablePath() { return fs::read_symlink("/proc/self/exe"); }
uint32_t processId() { return static_cast<uint32_t>(getpid()); }
void localTime(std::time_t tt, std::tm &out) { localtime_r(&tt, &out); }

std::vector<std::filesystem::path> candidateCjkFonts() {
    std::vector<fs::path> fonts;
    auto addRoot = [&](const fs::path &root) {
        if (!root.is_absolute()) return;
        fonts.push_back(root / "fonts/NotoSansCJK-Regular.ttc");
        fonts.push_back(root / "fonts/opentype/noto/NotoSansCJK-Regular.ttc");
        fonts.push_back(root / "fonts/noto-cjk/NotoSansCJK-Regular.ttc");
        fonts.push_back(root / "fonts/truetype/wqy/wqy-zenhei.ttc");
    };
    const auto *dataHome = std::getenv("XDG_DATA_HOME");
    if (dataHome && fs::path(dataHome).is_absolute()) addRoot(dataHome);
    else if (const auto *home = std::getenv("HOME")) addRoot(fs::path(home) / ".local/share");
    const auto *dataDirs = std::getenv("XDG_DATA_DIRS");
    std::istringstream dirs(dataDirs && *dataDirs ? dataDirs : "/usr/local/share:/usr/share");
    std::string dir;
    while (std::getline(dirs, dir, ':')) addRoot(dir);
    return fonts;
}

} // namespace render::platform
