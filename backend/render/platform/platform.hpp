#pragma once
#ifndef RENDER_STANDALONE_UI
#define RENDER_STANDALONE_UI 0
#endif
#include "Common/interface/RefCntAutoPtr.hpp"
#include "Graphics/GraphicsEngine/interface/DeviceContext.h"
#include "Graphics/GraphicsEngine/interface/Fence.h"
#include "Graphics/GraphicsEngine/interface/RenderDevice.h"
#include "Graphics/GraphicsEngine/interface/SwapChain.h"
#include "Platforms/interface/NativeWindow.h"
#include "host.hpp"

namespace render::platform {

struct AdapterInfo {
    Diligent::Uint32 id = 0;
    Diligent::GraphicsAdapterInfo info{};
    uint64_t luid = 0;
    uint64_t dedicatedVramBytes = 0;
    std::string hardwareId;
    const char *typeName() const {
        if (info.Type == Diligent::ADAPTER_TYPE_DISCRETE) return "discrete";
        if (info.Type == Diligent::ADAPTER_TYPE_INTEGRATED) return "integrated";
        return "software";
    }
};

enum class FenceWaitResult {
    Completed,
    Timeout,
    DeviceRemoved
};

struct GraphicsContext {
    Diligent::RefCntAutoPtr<Diligent::IRenderDevice> device;
    Diligent::RefCntAutoPtr<Diligent::IDeviceContext> context;
    Diligent::RefCntAutoPtr<Diligent::ISwapChain> chain;
    std::string backendName;

    bool supportsInlineRays() const {
        const auto &info = device->GetDeviceInfo();
        return (info.Type != Diligent::RENDER_DEVICE_TYPE_VULKAN || info.APIVersion >= Diligent::Version{1, 3}) &&
               info.Features.RayTracing == Diligent::DEVICE_FEATURE_STATE_ENABLED &&
               (device->GetAdapterInfo().RayTracing.CapFlags & Diligent::RAY_TRACING_CAP_FLAG_INLINE_RAY_TRACING);
    }
};

#if RENDER_STANDALONE_UI
struct UiRect {
    int left = 0, top = 0, right = 0, bottom = 0;
};

// Standalone interactive OS window. NEVER instantiated in --headless or --host-port mode.
class NativeWindow {
  public:
    NativeWindow(unsigned width, unsigned height, bool noActivate, bool hidden, bool adaptiveDefault);
    ~NativeWindow();
    NativeWindow(const NativeWindow &) = delete;
    NativeWindow &operator=(const NativeWindow &) = delete;

    bool poll();
    void showAfterFirstFrame(bool noActivate);
    InputState consumeInput();
    std::pair<unsigned, unsigned> size() const;
    float dpiScale() const;
    double displayRefreshHz();
    void setTitle(const std::string &text);
    void setUiEnabled(bool enabled);
    void setUiScale(unsigned clientW, unsigned clientH, unsigned renderW, unsigned renderH);
    void setUiPanelRects(UiRect mainPanel, UiRect propsPanel);
    void cancelInput();
    const Diligent::NativeWindow &nativeHandle() const;

  private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};
#endif

// Graphics backend factory (D3D12 on Windows, Vulkan on Linux).
std::vector<AdapterInfo> enumerateAdapters(bool enableDebugLayer, bool allowSoftware);
void createGraphicsDevice(const AdapterInfo &adapter, bool enableDebugLayer, GraphicsContext &out);
#if RENDER_STANDALONE_UI
void createWindowSwapChain(GraphicsContext &g, const NativeWindow &window);
void presentWindowSwapChain(GraphicsContext &g, bool vsync);
#endif
const char *graphicsBackendLabel();
std::string driverVersion(Diligent::IRenderDevice *device);
FenceWaitResult waitForFence(Diligent::IRenderDevice *device, Diligent::IFence *fence, uint64_t value, uint32_t timeoutMs = 2000);
std::string describeDeviceRemovedReason(Diligent::IRenderDevice *device);

} // namespace render::platform
