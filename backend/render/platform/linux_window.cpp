#include "platform.hpp"

#include <xcb/xcb.h>

#include "window_input.hpp"

#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <stdexcept>

namespace render::platform {

namespace {

template <class T> auto xcbReply(T *p) { return std::unique_ptr<T, decltype(&std::free)>{p, &std::free}; }

xcb_atom_t internAtom(xcb_connection_t *c, const char *name) {
    auto r = xcbReply(xcb_intern_atom_reply(c, xcb_intern_atom(c, 0, std::strlen(name), name), nullptr));
    if (!r) throw std::runtime_error("XCB atom lookup failed");
    return r->atom;
}

} // namespace

struct NativeWindow::Impl : detail::WindowState {
    unsigned deleteEvent = 0, protocols = 0;
    unsigned currentWidth = 0, currentHeight = 0;
    bool mapped = true;
    bool hiddenAtStartup = false;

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
                if (detail::editImGuiNumber(impl_->ui, digit, editKey, down)) break;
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

} // namespace render::platform
