#include "driver.hpp"
#include "nv12.hpp"
#include <ffnvcodec/dynlink_cuda.h>
#include <ffnvcodec/nvEncodeAPI.h>

namespace render::video {
namespace {
void check(NVENCSTATUS status, const char *stage) {
    if (status != NV_ENC_SUCCESS)
        throw std::runtime_error(std::string("NVENC ") + stage + ": " + std::to_string(status));
}

class NvEncoder final : public Encoder {
    Library cuda{"libcuda.so.1"}, driver{"libnvidia-encode.so.1"};
    tcuCtxDestroy_v2 *destroy = cuda.load<tcuCtxDestroy_v2>("cuCtxDestroy_v2");
    CUcontext context = nullptr;
    NV_ENCODE_API_FUNCTION_LIST api{};
    void *session = nullptr;
    NV_ENC_INPUT_PTR input = nullptr;
    NV_ENC_OUTPUT_PTR output = nullptr;
    Config config;
    unsigned frame = 0;

    void selectDevice() {
        auto init = cuda.load<tcuInit>("cuInit");
        auto count = cuda.load<tcuDeviceGetCount>("cuDeviceGetCount");
        auto device = cuda.load<tcuDeviceGet>("cuDeviceGet");
        auto uuid = cuda.load<tcuDeviceGetUuid>("cuDeviceGetUuid");
        auto create = cuda.load<tcuCtxCreate_v2>("cuCtxCreate_v2");
        int n = 0;
        if (init(0) || count(&n)) throw std::runtime_error("CUDA unavailable");
        for (int i = 0; i < n; ++i) {
            CUdevice gpu;
            CUuuid id{};
            if (device(&gpu, i) || uuid(&id, gpu)) continue;
            std::string name = "vulkan:";
            for (uint8_t b : id.bytes) {
                name += "0123456789abcdef"[b >> 4];
                name += "0123456789abcdef"[b & 15];
            }
            if (name == config.adapter && !create(&context, CU_CTX_SCHED_BLOCKING_SYNC, gpu)) return;
        }
        throw std::runtime_error("No CUDA device for Vulkan adapter");
    }

    void configure() {
        const auto codec = config.hevc() ? NV_ENC_CODEC_HEVC_GUID : NV_ENC_CODEC_H264_GUID;
        const auto tuning = NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY;
        NV_ENC_PRESET_CONFIG preset{};
        preset.version = NV_ENC_PRESET_CONFIG_VER;
        preset.presetCfg.version = NV_ENC_CONFIG_VER;
        check(api.nvEncGetEncodePresetConfigEx(session, codec, NV_ENC_PRESET_P3_GUID, tuning, &preset), "preset");
        auto &cfg = preset.presetCfg;
        cfg.profileGUID = config.hevc() ? NV_ENC_HEVC_PROFILE_MAIN_GUID : NV_ENC_H264_PROFILE_HIGH_GUID;
        cfg.frameIntervalP = 1;
        cfg.gopLength = config.fps;
        cfg.rcParams.rateControlMode = NV_ENC_PARAMS_RC_CBR;
        cfg.rcParams.averageBitRate = config.bitrate();
        cfg.rcParams.vbvBufferSize = (config.bitrate() / std::max(1u, config.fps)) * 3u;
        cfg.rcParams.vbvInitialDelay = cfg.rcParams.vbvBufferSize;
        cfg.rcParams.enableLookahead = 0;
        cfg.rcParams.zeroReorderDelay = 1;
        auto &avc = cfg.encodeCodecConfig.h264Config;
        auto &hevc = cfg.encodeCodecConfig.hevcConfig;
        if (config.hevc()) {
            hevc.repeatSPSPPS = 1;
            hevc.idrPeriod = config.fps;
        } else {
            avc.repeatSPSPPS = 1;
            avc.idrPeriod = config.fps;
        }
        auto &vui = config.hevc() ? hevc.hevcVUIParameters : avc.h264VUIParameters;
        vui.videoSignalTypePresentFlag = 1;
        vui.colourDescriptionPresentFlag = 1;
        vui.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
        vui.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709;
        vui.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;
        NV_ENC_INITIALIZE_PARAMS params{};
        params.version = NV_ENC_INITIALIZE_PARAMS_VER;
        params.encodeGUID = codec;
        params.presetGUID = NV_ENC_PRESET_P3_GUID;
        params.tuningInfo = tuning;
        params.encodeWidth = params.darWidth = config.width;
        params.encodeHeight = params.darHeight = config.height;
        params.frameRateNum = config.fps;
        params.frameRateDen = 1;
        params.enablePTD = 1;
        params.encodeConfig = &cfg;
        check(api.nvEncInitializeEncoder(session, &params), "initialize");
    }
public:
    explicit NvEncoder(const Config &cfg) : config(cfg) {}
    void start() {
        selectDevice();
        if (auto maxVersionFn = driver.load<decltype(NvEncodeAPIGetMaxSupportedVersion)>("NvEncodeAPIGetMaxSupportedVersion")) {
            uint32_t maxVer = 0;
            if (maxVersionFn(&maxVer) == NV_ENC_SUCCESS && maxVer < NVENCAPI_VERSION) {
                throw std::runtime_error("NVENC driver API too old (driver=" + std::to_string(maxVer >> 4) + "." +
                                         std::to_string(maxVer & 0xFu) + ", required=" +
                                         std::to_string(NVENCAPI_MAJOR_VERSION) + "." +
                                         std::to_string(NVENCAPI_MINOR_VERSION) + ")");
            }
        }
        api.version = NV_ENCODE_API_FUNCTION_LIST_VER;
        auto create = driver.load<decltype(NvEncodeAPICreateInstance)>("NvEncodeAPICreateInstance");
        check(create(&api), "driver API");
        NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS args{};
        args.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
        args.deviceType = NV_ENC_DEVICE_TYPE_CUDA;
        args.device = context;
        args.apiVersion = NVENCAPI_VERSION;
        check(api.nvEncOpenEncodeSessionEx(&args, &session), "session");
        configure();
        NV_ENC_CREATE_INPUT_BUFFER source{};
        source.version = NV_ENC_CREATE_INPUT_BUFFER_VER;
        source.width = config.width;
        source.height = config.height;
        source.bufferFmt = NV_ENC_BUFFER_FORMAT_NV12;
        check(api.nvEncCreateInputBuffer(session, &source), "input");
        input = source.inputBuffer;
        NV_ENC_CREATE_BITSTREAM_BUFFER destination{};
        destination.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
        check(api.nvEncCreateBitstreamBuffer(session, &destination), "output");
        output = destination.bitstreamBuffer;
    }
    ~NvEncoder() override {
        if (output) api.nvEncDestroyBitstreamBuffer(session, output);
        if (input) api.nvEncDestroyInputBuffer(session, input);
        if (session) api.nvEncDestroyEncoder(session);
        if (context) destroy(context);
    }
    const char *name() const override { return "NVENC"; }
    void encode(const uint8_t *bgra, AccessUnit &unit, bool forceKey) override {
        NV_ENC_LOCK_INPUT_BUFFER map{};
        map.version = NV_ENC_LOCK_INPUT_BUFFER_VER;
        map.inputBuffer = input;
        check(api.nvEncLockInputBuffer(session, &map), "map input");
        auto *pixels = static_cast<uint8_t *>(map.bufferDataPtr);
        nv12(bgra, config.width, config.height, pixels, map.pitch, pixels + map.pitch * config.height, map.pitch);
        check(api.nvEncUnlockInputBuffer(session, input), "unmap input");
        NV_ENC_PIC_PARAMS picture{};
        picture.version = NV_ENC_PIC_PARAMS_VER;
        picture.inputBuffer = input;
        picture.inputWidth = config.width;
        picture.inputHeight = config.height;
        picture.inputPitch = map.pitch;
        if (forceKey || frame == 0)
            picture.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
        picture.inputTimeStamp = frame++;
        picture.outputBitstream = output;
        picture.bufferFmt = NV_ENC_BUFFER_FORMAT_NV12;
        picture.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
        check(api.nvEncEncodePicture(session, &picture), "encode");
        NV_ENC_LOCK_BITSTREAM data{};
        data.version = NV_ENC_LOCK_BITSTREAM_VER;
        data.outputBitstream = output;
        check(api.nvEncLockBitstream(session, &data), "map output");
        const auto *bytes = static_cast<const uint8_t *>(data.bitstreamBufferPtr);
        unit.bytes.assign(bytes, bytes + data.bitstreamSizeInBytes);
        unit.key = data.pictureType == NV_ENC_PIC_TYPE_IDR;
        check(api.nvEncUnlockBitstream(session, output), "unmap output");
    }
};
} // namespace
std::unique_ptr<Encoder> nvenc(const Config &config) {
    auto encoder = std::make_unique<NvEncoder>(config);
    encoder->start();
    return encoder;
}
} // namespace render::video
