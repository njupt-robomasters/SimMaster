#include "platform.hpp"
#include "logger.hpp"

// Match Diligent's Vulkan dispatch table instead of declaring the pointers as functions.
#include "ThirdParty/volk/volk.h"
#include "Graphics/GraphicsEngineVulkan/interface/EngineFactoryVk.h"
#include "Graphics/GraphicsEngineVulkan/interface/FenceVk.h"
#include "Graphics/GraphicsEngineVulkan/interface/RenderDeviceVk.h"
#include "diligent_log.hpp"

#include <algorithm>
#include <chrono>
#include <stdexcept>
#include <thread>
#include <utility>

using namespace Diligent;

namespace render::platform {

namespace {

IEngineFactoryVk *getFactory() {
    auto *factory = GetEngineFactoryVk();
    factory->SetMessageCallback(diligent_log::messageCallback);
    return factory;
}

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
    factory->CreateSwapChainVk(g.device, g.context, sc, window.nativeHandle(), &g.chain);
    if (!g.chain) throw std::runtime_error("Cannot create Vulkan swap chain");
}

void presentWindowSwapChain(GraphicsContext &g, bool vsync) {
    if (g.chain) g.chain->Present(vsync ? 1 : 0);
}
#endif

std::string driverVersion(IRenderDevice *device) {
    RefCntAutoPtr<IRenderDeviceVk> native{device, IID_RenderDeviceVk};
    if (!native) return "unknown";
    VkPhysicalDeviceProperties props{};
    vkGetPhysicalDeviceProperties(native->GetVkPhysicalDevice(), &props);
    return std::to_string(props.driverVersion);
}

const char *graphicsBackendLabel() { return "Vulkan"; }

FenceWaitResult waitForFence(Diligent::IRenderDevice *device, Diligent::IFence *fence, uint64_t value, uint32_t timeoutMs) {
    if (!fence) return FenceWaitResult::Completed;
    const uint64_t initial = fence->GetCompletedValue();
    if (initial == UINT64_MAX) return FenceWaitResult::DeviceRemoved;
    if (initial >= value) return FenceWaitResult::Completed;

    if (device && vkWaitSemaphores) {
        RefCntAutoPtr<IRenderDeviceVk> devVk{device, IID_RenderDeviceVk};
        RefCntAutoPtr<IFenceVk> fenceVk{fence, IID_FenceVk};
        VkDevice vkDev = devVk ? devVk->GetVkDevice() : VK_NULL_HANDLE;
        VkSemaphore sem = fenceVk ? fenceVk->GetVkSemaphore() : VK_NULL_HANDLE;
        if (vkDev != VK_NULL_HANDLE && sem != VK_NULL_HANDLE) {
            VkSemaphoreWaitInfo waitInfo{};
            waitInfo.sType = VK_STRUCTURE_TYPE_SEMAPHORE_WAIT_INFO;
            waitInfo.semaphoreCount = 1;
            waitInfo.pSemaphores = &sem;
            waitInfo.pValues = &value;
            const VkResult res = vkWaitSemaphores(vkDev, &waitInfo, static_cast<uint64_t>(timeoutMs) * 1000000ull);
            if (res == VK_SUCCESS) return FenceWaitResult::Completed;
            if (res == VK_TIMEOUT) return FenceWaitResult::Timeout;
            if (res == VK_ERROR_DEVICE_LOST) return FenceWaitResult::DeviceRemoved;
        }
    }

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

std::string describeDeviceRemovedReason(Diligent::IRenderDevice *) {
    return "Vulkan device lost (VK_ERROR_DEVICE_LOST)";
}

} // namespace render::platform
