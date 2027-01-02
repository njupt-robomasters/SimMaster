#include "encoder.hpp"
#include "nv12.hpp"
#include <windows.h>
#include <wrl/client.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mftransform.h>
#include <icodecapi.h>
#include <codecapi.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <mutex>
#include <sstream>
#include <stdexcept>

namespace render::video {
namespace {
using Microsoft::WRL::ComPtr;
using Clock = std::chrono::steady_clock;

void check(HRESULT hr, const char *stage) {
    if (SUCCEEDED(hr)) return;
    std::ostringstream message;
    message << "Media Foundation " << stage << ": 0x" << std::hex << unsigned(hr);
    throw std::runtime_error(message.str());
}

struct Foundation {
    HMODULE library = LoadLibraryExW(L"mfplat.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    Foundation() {
        if (!library) throw std::runtime_error("Media Foundation unavailable");
        auto hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        if (SUCCEEDED(hr)) {
            hr = MFStartup(MF_VERSION, MFSTARTUP_LITE);
            if (FAILED(hr)) CoUninitialize();
        }
        if (FAILED(hr)) FreeLibrary(library);
        check(hr, "startup");
    }
    ~Foundation() {
        MFShutdown();
        CoUninitialize();
        FreeLibrary(library);
    }
};

struct Devices {
    IMFActivate **items = nullptr;
    UINT32 count = 0;
    ~Devices() {
        for (UINT32 i = 0; i < count; ++i) items[i]->Release();
        CoTaskMemFree(items);
    }
};

// Ensures activated hardware MFTs always flush and call ShutdownObject() on any throw path.
struct ActivatedMft {
    ComPtr<IMFActivate> device;
    ComPtr<IMFTransform> transform;
    bool streaming = false;

    void shutdown() {
        if (transform && streaming) {
            transform->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            transform->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            transform->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            streaming = false;
        }
        transform.Reset();
        if (device) {
            device->ShutdownObject();
            device.Reset();
        }
    }
    ~ActivatedMft() { shutdown(); }
};

class AsyncEventPump final : public IMFAsyncCallback {
    std::atomic<ULONG> refs_{1};
    std::mutex mu_;
    ComPtr<IMFMediaEventGenerator> events_;
    HANDLE wake_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    unsigned inputs_ = 0, outputs_ = 0;
    HRESULT errorHr_ = S_OK;
    bool stopping_ = false;

    ~AsyncEventPump() {
        if (wake_) CloseHandle(wake_);
    }

  public:
    AsyncEventPump() {
        if (!wake_) throw std::runtime_error("Media Foundation event creation failed");
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void **ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == __uuidof(IUnknown) || riid == __uuidof(IMFAsyncCallback)) {
            *ppv = static_cast<IMFAsyncCallback *>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return refs_.fetch_add(1, std::memory_order_relaxed) + 1; }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG n = refs_.fetch_sub(1, std::memory_order_acq_rel) - 1;
        if (n == 0) delete this;
        return n;
    }
    HRESULT STDMETHODCALLTYPE GetParameters(DWORD *, DWORD *) override { return E_NOTIMPL; }

    HRESULT STDMETHODCALLTYPE Invoke(IMFAsyncResult *result) override {
        ComPtr<IMFMediaEventGenerator> gen;
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (stopping_ || !events_) return S_OK;
            gen = events_;
        }
        ComPtr<IMFMediaEvent> event;
        HRESULT hr = gen->EndGetEvent(result, &event);
        HRESULT status = S_OK;
        MediaEventType type = MEUnknown;
        if (SUCCEEDED(hr) && event) {
            hr = event->GetStatus(&status);
            if (SUCCEEDED(hr)) hr = event->GetType(&type);
        }
        bool rearm = false;
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (stopping_) return S_OK;
            if (FAILED(hr)) {
                errorHr_ = hr;
            } else if (FAILED(status)) {
                errorHr_ = status;
            } else {
                if (type == METransformNeedInput) ++inputs_;
                else if (type == METransformHaveOutput) ++outputs_;
                rearm = true;
            }
        }
        SetEvent(wake_);
        if (rearm) {
            const HRESULT nextHr = gen->BeginGetEvent(this, nullptr);
            if (FAILED(nextHr)) {
                std::lock_guard<std::mutex> lock(mu_);
                if (!stopping_ && SUCCEEDED(errorHr_)) errorHr_ = nextHr;
                SetEvent(wake_);
            }
        }
        return S_OK;
    }

    void start(IMFMediaEventGenerator *gen) {
        {
            std::lock_guard<std::mutex> lock(mu_);
            events_ = gen;
            stopping_ = false;
            inputs_ = outputs_ = 0;
            errorHr_ = S_OK;
        }
        check(gen->BeginGetEvent(this, nullptr), "begin event");
    }

    void stop() {
        {
            std::lock_guard<std::mutex> lock(mu_);
            stopping_ = true;
            events_.Reset();
        }
        SetEvent(wake_);
    }

    void wait(bool input) {
        const auto deadline = Clock::now() + std::chrono::milliseconds(800);
        for (;;) {
            {
                std::lock_guard<std::mutex> lock(mu_);
                if (FAILED(errorHr_)) check(errorHr_, "async");
                auto &credits = input ? inputs_ : outputs_;
                if (credits > 0) {
                    --credits;
                    return;
                }
            }
            const auto remainMs = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - Clock::now()).count();
            if (remainMs <= 0)
                throw std::runtime_error(input ? "MFT input timeout" : "MFT output timeout");
            const DWORD res = WaitForSingleObject(wake_, static_cast<DWORD>(remainMs));
            if (res == WAIT_FAILED) throw std::runtime_error("MFT event wait failed");
        }
    }
};

ComPtr<IMFMediaType> media(const Config &cfg, GUID subtype) {
    ComPtr<IMFMediaType> type;
    check(MFCreateMediaType(&type), "create type");
    type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    type->SetGUID(MF_MT_SUBTYPE, subtype);
    MFSetAttributeSize(type.Get(), MF_MT_FRAME_SIZE, cfg.width, cfg.height);
    MFSetAttributeRatio(type.Get(), MF_MT_FRAME_RATE, cfg.fps, 1);
    MFSetAttributeRatio(type.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    type->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    type->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
    type->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
    type->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
    type->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
    return type;
}

ComPtr<IMFSample> makeSample(DWORD size, ComPtr<IMFMediaBuffer> *outBuffer = nullptr) {
    ComPtr<IMFSample> result;
    ComPtr<IMFMediaBuffer> buffer;
    check(MFCreateSample(&result), "create sample");
    check(MFCreateMemoryBuffer(size, &buffer), "allocate");
    check(result->AddBuffer(buffer.Get()), "attach");
    if (outBuffer) *outBuffer = buffer;
    return result;
}

void property(ICodecAPI *api, const GUID &key, ULONG value, VARTYPE type = VT_UI4) {
    VARIANT setting{};
    setting.vt = type;
    if (type == VT_BOOL) setting.boolVal = value ? VARIANT_TRUE : VARIANT_FALSE;
    else setting.ulVal = value;
    // Drivers expose different optional controls. The synchronous one-in,
    // one-out contract below also rejects lookahead and frame reordering.
    api->SetValue(&key, &setting);
}

class HardwareTransform final : public Encoder {
    Foundation runtime;
    Config config;
    ActivatedMft mft;
    ComPtr<IMFMediaEventGenerator> events;
    ComPtr<ICodecAPI> codecApi;
    ComPtr<AsyncEventPump> pump;
    MFT_OUTPUT_STREAM_INFO info{};
    std::array<ComPtr<IMFSample>, 2> inputSamples;
    std::array<ComPtr<IMFMediaBuffer>, 2> inputBuffers;
    ComPtr<IMFSample> outputSample;
    ComPtr<IMFMediaBuffer> outputBuffer;
    LONGLONG timestamp = 0;
    unsigned frameIndex = 0;
    std::string label;

    void allocateOutputSampleIfNeeded() {
        outputSample.Reset();
        outputBuffer.Reset();
        if (!(info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES)) {
            const DWORD bytes = std::max<DWORD>(info.cbSize, 256u * 1024u);
            outputSample = makeSample(bytes, &outputBuffer);
        }
    }

    void activate(const GUID &subtype) {
        if (config.adapter.size() <= 5 || config.adapter.compare(0, 5, "dxgi:") != 0)
            throw std::runtime_error("Unsupported D3D12 adapter identifier for MFT");
        const uint64_t luid = std::stoull(config.adapter.substr(5));
        ComPtr<IMFAttributes> filter;
        check(MFCreateAttributes(&filter, 1), "filter");
        check(filter->SetBlob(MFT_ENUM_ADAPTER_LUID, reinterpret_cast<const BYTE *>(&luid), sizeof(luid)), "LUID");
        Devices list;
        const MFT_REGISTER_TYPE_INFO output{MFMediaType_Video, subtype};
        check(MFTEnum2(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
            nullptr, &output, filter.Get(), &list.items, &list.count), "enumeration");
        if (!list.count) throw std::runtime_error("No hardware MFT on the D3D12 adapter");
        mft.device = list.items[0];
        check(mft.device->ActivateObject(IID_PPV_ARGS(&mft.transform)), "activate");
        wchar_t name[256]{};
        mft.device->GetString(MFT_FRIENDLY_NAME_Attribute, name, 256, nullptr);
        char utf8[1024]{};
        WideCharToMultiByte(CP_UTF8, 0, name, -1, utf8, sizeof(utf8), nullptr, nullptr);
        label = std::string("Media Foundation / ") + utf8;
        ComPtr<IMFAttributes> attributes;
        check(mft.transform->GetAttributes(&attributes), "attributes");
        check(attributes->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE), "async unlock");
        attributes->SetUINT32(MF_LOW_LATENCY, TRUE);
        check(mft.transform.As(&events), "async events");
        check(mft.transform.As(&codecApi), "codec API");
        property(codecApi.Get(), CODECAPI_AVLowLatencyMode, 1, VT_BOOL);
        property(codecApi.Get(), CODECAPI_AVEncCommonRealTime, 1, VT_BOOL);
        property(codecApi.Get(), CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR);
        property(codecApi.Get(), CODECAPI_AVEncMPVDefaultBPictureCount, 0);
        property(codecApi.Get(), CODECAPI_AVEncMPVGOPSize, config.fps);
        auto encoded = media(config, subtype);
        encoded->SetUINT32(MF_MT_AVG_BITRATE, config.bitrate());
        encoded->SetUINT32(MF_MT_MPEG2_PROFILE, config.hevc() ? UINT32(eAVEncH265VProfile_Main_420_8) : UINT32(eAVEncH264VProfile_High));
        check(mft.transform->SetOutputType(0, encoded.Get(), 0), "output type");
        auto input = media(config, MFVideoFormat_NV12);
        input->SetUINT32(MF_MT_DEFAULT_STRIDE, config.width);
        check(mft.transform->SetInputType(0, input.Get(), 0), "NV12 input");
        property(codecApi.Get(), CODECAPI_AVEncMPVDefaultBPictureCount, 0);
        check(mft.transform->GetOutputStreamInfo(0, &info), "stream info");

        const DWORD nv12Bytes = static_cast<DWORD>(uint64_t(config.width) * config.height * 3 / 2);
        for (size_t i = 0; i < inputSamples.size(); ++i)
            inputSamples[i] = makeSample(nv12Bytes, &inputBuffers[i]);
        allocateOutputSampleIfNeeded();

        pump.Attach(new AsyncEventPump());
        check(mft.transform->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0), "begin");
        mft.streaming = true;
        check(mft.transform->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0), "start");
        pump->start(events.Get());
    }

  public:
    explicit HardwareTransform(const Config &cfg) : config(cfg) {
        activate(config.hevc() ? MFVideoFormat_HEVC : MFVideoFormat_H264);
    }
    ~HardwareTransform() override {
        if (pump) pump->stop();
        codecApi.Reset();
        events.Reset();
        mft.shutdown();
    }
    const char *name() const override { return label.c_str(); }
    void encode(const uint8_t *bgra, AccessUnit &unit, bool forceKey) override {
        pump->wait(true);
        const unsigned area = config.width * config.height;
        const size_t slot = (frameIndex++) & 1u;
        auto &input = inputSamples[slot];
        auto &source = inputBuffers[slot];
        BYTE *ptr = nullptr;
        check(source->Lock(&ptr, nullptr, nullptr), "lock input");
        nv12(bgra, config.width, config.height, ptr, config.width, ptr + area, config.width);
        source->Unlock();
        source->SetCurrentLength(area * 3 / 2);
        const auto duration = 10000000 / config.fps;
        input->SetSampleTime(timestamp);
        input->SetSampleDuration(duration);
        if (forceKey && codecApi) property(codecApi.Get(), CODECAPI_AVEncVideoForceKeyFrame, 1);
        check(mft.transform->ProcessInput(0, input.Get(), 0), "input");
        pump->wait(false);

        ComPtr<IMFSample> output;
        for (int attempt = 0; attempt < 2; ++attempt) {
            output.Reset();
            if (!(info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES)) {
                if (!outputSample) allocateOutputSampleIfNeeded();
                outputBuffer->SetCurrentLength(0);
                output = outputSample;
            }
            MFT_OUTPUT_DATA_BUFFER result{};
            result.pSample = output.Get();
            DWORD status{};
            const auto hr = mft.transform->ProcessOutput(0, 1, &result, &status);
            if (result.pEvents) result.pEvents->Release();
            if (hr == MF_E_TRANSFORM_STREAM_CHANGE && attempt == 0) {
                ComPtr<IMFMediaType> updated;
                check(mft.transform->GetOutputAvailableType(0, 0, &updated), "stream change type");
                check(mft.transform->SetOutputType(0, updated.Get(), 0), "stream change set type");
                check(mft.transform->GetOutputStreamInfo(0, &info), "stream change info");
                allocateOutputSampleIfNeeded();
                continue;
            }
            if (!output) output.Attach(result.pSample);
            check(hr, "output");
            break;
        }
        if (!output) throw std::runtime_error("Empty MFT output");
        LONGLONG pts{};
        if (SUCCEEDED(output->GetSampleTime(&pts)) && pts != timestamp)
            throw std::runtime_error("Reordered MFT output");
        ComPtr<IMFMediaBuffer> buffer;
        check(output->ConvertToContiguousBuffer(&buffer), "access unit");
        DWORD size = 0;
        check(buffer->Lock(&ptr, nullptr, &size), "lock output");
        unit.bytes.assign(ptr, ptr + size);
        buffer->Unlock();
        unit.key = MFGetAttributeUINT32(output.Get(), MFSampleExtension_CleanPoint, FALSE) != 0;
        timestamp += duration;
    }
};
} // namespace
std::unique_ptr<Encoder> open(const Config &config) { return std::make_unique<HardwareTransform>(config); }
} // namespace render::video
