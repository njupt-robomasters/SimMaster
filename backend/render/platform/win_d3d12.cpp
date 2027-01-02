#include "platform.hpp"
#include "logger.hpp"

#include <windows.h>
#include <d3d12.h>
#include <d3d12sdklayers.h>
#include <dxgi1_5.h>
#include <winternl.h>
#include <d3dkmthk.h>
#include <wrl/client.h>

#include "Graphics/GraphicsEngineD3D12/interface/EngineFactoryD3D12.h"
#include "Graphics/GraphicsEngineD3D12/interface/FenceD3D12.h"
#include "Graphics/GraphicsEngineD3D12/interface/RenderDeviceD3D12.h"
#include "diligent_log.hpp"

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <stdexcept>
#include <thread>

using namespace Diligent;

// Hook invoked by cmake/dxgi.cmake's patched Diligent SwapChainD3DBase.hpp.
namespace RenderDXGI {
DWORD WaitForSlot(HANDLE handle) {
    return WaitForSingleObject(handle, 500);
}
} // namespace RenderDXGI

namespace render::platform {

namespace {

IEngineFactoryD3D12 *getFactory() {
    auto *factory = GetEngineFactoryD3D12();
    if (!factory->LoadD3D12()) throw std::runtime_error("Cannot load Direct3D 12");
    factory->SetMessageCallback(diligent_log::messageCallback);
    return factory;
}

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

} // namespace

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

#if RENDER_STANDALONE_UI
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
#endif

const char *graphicsBackendLabel() { return "D3D12"; }

FenceWaitResult waitForFence(Diligent::IRenderDevice *, Diligent::IFence *fence, uint64_t value, uint32_t timeoutMs) {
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

} // namespace render::platform
