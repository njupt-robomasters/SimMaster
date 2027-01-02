#include "host.hpp"

#include <windows.h>
#include <pdh.h>
#include <pdhmsg.h>
#include <dxgi1_5.h>
#include <wrl/client.h>

#include <algorithm>
#include <cmath>
#include <condition_variable>
#include <cwchar>
#include <cwctype>
#include <map>
#include <memory>
#include <mutex>
#include <thread>

namespace render::platform {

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

    Impl(uint64_t luid, uint32_t sampleIntervalMs, bool processOnly)
        : intervalMs(std::clamp(sampleIntervalMs, 200u, 5000u)) {
        const uint32_t sleepMs = intervalMs;
        worker = std::thread([this, luid, sleepMs, processOnly]() {
            PDH_HQUERY query{};
            PDH_HCOUNTER gpuCounter{}, cpuUtil{};
            wchar_t devTok[64];
            swprintf_s(devTok, L"_luid_0x%08x_0x%08x_", static_cast<unsigned>(luid >> 32), static_cast<unsigned>(luid));
            const std::wstring devKey(devTok);
            const std::wstring pidKey = L"pid_" + std::to_wstring(GetCurrentProcessId()) + L"_";
            if (PdhOpenQueryW(nullptr, 0, &query) == ERROR_SUCCESS) {
                const std::wstring gpuPath = processOnly
                    ? (L"\\GPU Engine(" + pidKey + L"*)\\Utilization Percentage")
                    : std::wstring(LR"(\GPU Engine(*)\Utilization Percentage)");
                PdhAddEnglishCounterW(query, gpuPath.c_str(), 0, &gpuCounter);
                if (!processOnly)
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
            T prev = processOnly ? T{} : readCpu();
            T hist[4] = {prev, prev, prev, prev};
            unsigned cur = 0;
            for (;;) {
                std::unique_lock g(lock);
                if (wake.wait_for(g, std::chrono::milliseconds(sleepMs), [this] { return stop; })) break;
                g.unlock();
                SystemLoad next{};
                if (!processOnly) {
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
                }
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
                                if (!processOnly) all[eng] += it.FmtValue.doubleValue;
                                if (key.rfind(pidKey, 0) == 0) own[eng] += it.FmtValue.doubleValue;
                            }
                            if (!processOnly)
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

SystemMonitor::SystemMonitor(uint64_t luid, uint32_t intervalMs, bool processOnly)
    : impl_(std::make_unique<Impl>(luid, intervalMs, processOnly)) {}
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

} // namespace render::platform
