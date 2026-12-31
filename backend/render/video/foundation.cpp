#include "encoder.hpp"
#include "nv12.hpp"
#include "precision_timer.hpp"
#include <windows.h>
#include <wrl/client.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mftransform.h>
#include <icodecapi.h>
#include <codecapi.h>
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

ComPtr<IMFSample> sample(DWORD size) {
    ComPtr<IMFSample> result;
    ComPtr<IMFMediaBuffer> buffer;
    check(MFCreateSample(&result), "create sample");
    check(MFCreateMemoryBuffer(size, &buffer), "allocate");
    check(result->AddBuffer(buffer.Get()), "attach");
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
    ComPtr<IMFActivate> device;
    ComPtr<IMFTransform> transform;
    ComPtr<IMFMediaEventGenerator> events;
    MFT_OUTPUT_STREAM_INFO info{};
    LONGLONG timestamp = 0;
    unsigned inputs = 0, outputs = 0;
    std::string label;

    void wait(bool input) {
        auto &credits = input ? inputs : outputs;
        const auto until = Clock::now() + std::chrono::milliseconds(800);
        while (!credits) {
            ComPtr<IMFMediaEvent> event;
            auto hr = events->GetEvent(MF_EVENT_FLAG_NO_WAIT, &event);
            if (hr == MF_E_NO_EVENTS_AVAILABLE) {
                if (Clock::now() >= until) throw std::runtime_error(input ? "MFT input timeout" : "MFT output timeout");
                sm::waitUntil(Clock::now() + std::chrono::microseconds(200));
                continue;
            }
            check(hr, "event");
            check(event->GetStatus(&hr), "event status");
            check(hr, "async");
            MediaEventType type{};
            check(event->GetType(&type), "event type");
            if (type == METransformNeedInput) ++inputs;
            if (type == METransformHaveOutput) ++outputs;
        }
        --credits;
    }
    void activate(const GUID &subtype) {
        const uint64_t luid = std::stoull(config.adapter.substr(5));
        ComPtr<IMFAttributes> filter;
        check(MFCreateAttributes(&filter, 1), "filter");
        check(filter->SetBlob(MFT_ENUM_ADAPTER_LUID, reinterpret_cast<const BYTE *>(&luid), sizeof(luid)), "LUID");
        Devices list;
        const MFT_REGISTER_TYPE_INFO output{MFMediaType_Video, subtype};
        check(MFTEnum2(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
            nullptr, &output, filter.Get(), &list.items, &list.count), "enumeration");
        if (!list.count) throw std::runtime_error("No hardware MFT on the D3D12 adapter");
        device = list.items[0];
        check(device->ActivateObject(IID_PPV_ARGS(&transform)), "activate");
        wchar_t name[256]{};
        device->GetString(MFT_FRIENDLY_NAME_Attribute, name, 256, nullptr);
        char utf8[1024]{};
        WideCharToMultiByte(CP_UTF8, 0, name, -1, utf8, sizeof(utf8), nullptr, nullptr);
        label = std::string("Media Foundation / ") + utf8;
        ComPtr<IMFAttributes> attributes;
        check(transform->GetAttributes(&attributes), "attributes");
        check(attributes->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE), "async unlock");
        attributes->SetUINT32(MF_LOW_LATENCY, TRUE);
        check(transform.As(&events), "async events");
        ComPtr<ICodecAPI> api;
        check(transform.As(&api), "codec API");
        property(api.Get(), CODECAPI_AVLowLatencyMode, 1, VT_BOOL);
        property(api.Get(), CODECAPI_AVEncCommonRealTime, 1, VT_BOOL);
        property(api.Get(), CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR);
        property(api.Get(), CODECAPI_AVEncMPVDefaultBPictureCount, 0);
        property(api.Get(), CODECAPI_AVEncMPVGOPSize, config.fps);
        auto encoded = media(config, subtype);
        encoded->SetUINT32(MF_MT_AVG_BITRATE, config.bitrate());
        encoded->SetUINT32(MF_MT_MPEG2_PROFILE, config.hevc() ? UINT32(eAVEncH265VProfile_Main_420_8) : UINT32(eAVEncH264VProfile_High));
        check(transform->SetOutputType(0, encoded.Get(), 0), "output type");
        auto input = media(config, MFVideoFormat_NV12);
        input->SetUINT32(MF_MT_DEFAULT_STRIDE, config.width);
        check(transform->SetInputType(0, input.Get(), 0), "NV12 input");
        property(api.Get(), CODECAPI_AVEncMPVDefaultBPictureCount, 0);
        check(transform->GetOutputStreamInfo(0, &info), "stream info");
        check(transform->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0), "begin");
        check(transform->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0), "start");
    }
public:
    explicit HardwareTransform(const Config &cfg) : config(cfg) {
        activate(config.hevc() ? MFVideoFormat_HEVC : MFVideoFormat_H264);
    }
    ~HardwareTransform() override {
        transform->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
        transform->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
        transform->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
        device->ShutdownObject();
    }
    const char *name() const override { return label.c_str(); }
    void encode(const uint8_t *bgra, AccessUnit &unit) override {
        wait(true);
        const unsigned area = config.width * config.height;
        auto input = sample(area * 3 / 2);
        ComPtr<IMFMediaBuffer> source;
        check(input->GetBufferByIndex(0, &source), "input buffer");
        BYTE *ptr = nullptr;
        check(source->Lock(&ptr, nullptr, nullptr), "lock input");
        nv12(bgra, config.width, config.height, ptr, config.width, ptr + area, config.width);
        source->Unlock();
        source->SetCurrentLength(area * 3 / 2);
        const auto duration = 10000000 / config.fps;
        input->SetSampleTime(timestamp);
        input->SetSampleDuration(duration);
        check(transform->ProcessInput(0, input.Get(), 0), "input");
        wait(false);
        ComPtr<IMFSample> output;
        if (!(info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES)) output = sample(info.cbSize);
        MFT_OUTPUT_DATA_BUFFER result{};
        result.pSample = output.Get();
        DWORD status{};
        const auto hr = transform->ProcessOutput(0, 1, &result, &status);
        if (result.pEvents) result.pEvents->Release();
        if (!output) output.Attach(result.pSample);
        check(hr, "output");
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
