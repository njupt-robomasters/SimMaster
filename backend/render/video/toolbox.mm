#include "encoder.hpp"
#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>
#include <cstring>
#include <stdexcept>

namespace render::video {
namespace {
void check(OSStatus status, const char *stage) {
    if (status) throw std::runtime_error(std::string("VideoToolbox ") + stage + ": " + std::to_string(status));
}

void append(AccessUnit &unit, const uint8_t *bytes, size_t length) {
    unit.bytes.insert(unit.bytes.end(), {0, 0, 0, 1});
    unit.bytes.insert(unit.bytes.end(), bytes, bytes + length);
}

// VideoToolbox provides length-prefixed NALs. WebCodecs expects Annex B when
// configured without an avcC/hvcC record. Prepend out-of-band sets to IDRs.
void convert(CMSampleBufferRef sample, bool hevc, AccessUnit &unit) {
    auto format = CMSampleBufferGetFormatDescription(sample);
    int lengthSize = 0;
    size_t count = 0;
    auto get = hevc ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex
                    : CMVideoFormatDescriptionGetH264ParameterSetAtIndex;
    check(get(format, 0, nullptr, nullptr, &count, &lengthSize), "parameter count");
    if (lengthSize < 1 || lengthSize > 4) throw std::runtime_error("Invalid NAL length field");
    auto attachments = CMSampleBufferGetSampleAttachmentsArray(sample, false);
    unit.key = !attachments || !CFArrayGetCount(attachments) || !CFDictionaryContainsKey(
        static_cast<CFDictionaryRef>(CFArrayGetValueAtIndex(attachments, 0)), kCMSampleAttachmentKey_NotSync);
    if (unit.key) {
        for (size_t i = 0; i < count; ++i) {
            const uint8_t *bytes = nullptr;
            size_t length = 0;
            check(get(format, i, &bytes, &length, nullptr, nullptr), "parameter set");
            append(unit, bytes, length);
        }
    }
    auto block = CMSampleBufferGetDataBuffer(sample);
    if (!block) throw std::runtime_error("No compressed video buffer");
    const size_t size = CMBlockBufferGetDataLength(block);
    size_t offset = 0;
    while (offset < size) {
        uint8_t header[4]{};
        check(CMBlockBufferCopyDataBytes(block, offset, lengthSize, header), "NAL size");
        size_t bytes = 0;
        for (int i = 0; i < lengthSize; ++i) bytes = (bytes << 8) | header[i];
        offset += lengthSize;
        if (!bytes || offset > size || bytes > size - offset) throw std::runtime_error("Invalid NAL size");
        unit.bytes.insert(unit.bytes.end(), {0, 0, 0, 1});
        auto base = unit.bytes.size();
        unit.bytes.resize(base + bytes);
        check(CMBlockBufferCopyDataBytes(block, offset, bytes, unit.bytes.data() + base), "copy NAL");
        offset += bytes;
    }
}

class Toolbox final : public Encoder {
    Config cfg;
    VTCompressionSessionRef session = nullptr;
    CMSampleBufferRef encoded = nullptr;
    int64_t index = 0;
    static void receive(void *owner, void *, OSStatus status, VTEncodeInfoFlags flags, CMSampleBufferRef sample) {
        if (status || !sample || (flags & kVTEncodeInfo_FrameDropped)) return;
        auto &self = *static_cast<Toolbox *>(owner);
        CFRetain(sample);
        self.encoded = sample;
    }
public:
    explicit Toolbox(const Config &config) : cfg(config) {}
    void start() {
        @autoreleasepool {
            auto codec = cfg.hevc() ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264;
            NSDictionary *spec = @{
                (__bridge NSString *)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: @YES,
            };
            NSDictionary *source = @{
                (__bridge NSString *)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
                (__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{},
            };
            check(VTCompressionSessionCreate(nullptr, cfg.width, cfg.height, codec, (__bridge CFDictionaryRef)spec,
                (__bridge CFDictionaryRef)source, nullptr, receive, this, &session), "create");
            auto profile = cfg.hevc() ? kVTProfileLevel_HEVC_Main_AutoLevel : kVTProfileLevel_H264_High_AutoLevel;
            NSDictionary *settings = @{
                (__bridge NSString *)kVTCompressionPropertyKey_RealTime: @YES,
                (__bridge NSString *)kVTCompressionPropertyKey_AllowFrameReordering: @NO,
                (__bridge NSString *)kVTCompressionPropertyKey_ProfileLevel: (__bridge NSString *)profile,
                (__bridge NSString *)kVTCompressionPropertyKey_AverageBitRate: @(cfg.bitrate()),
                (__bridge NSString *)kVTCompressionPropertyKey_ExpectedFrameRate: @(cfg.fps),
                (__bridge NSString *)kVTCompressionPropertyKey_MaxKeyFrameInterval: @(cfg.fps),
            };
            check(VTSessionSetProperties(session, (__bridge CFDictionaryRef)settings), "configure");
            check(VTCompressionSessionPrepareToEncodeFrames(session), "prepare");
        }
    }
    ~Toolbox() override {
        if (session) {
            VTCompressionSessionInvalidate(session);
            CFRelease(session);
        }
        if (encoded) CFRelease(encoded);
    }
    const char *name() const override { return "VideoToolbox"; }
    void encode(const uint8_t *bgra, AccessUnit &unit) override {
        @autoreleasepool {
            auto pool = VTCompressionSessionGetPixelBufferPool(session);
            if (!pool) throw std::runtime_error("Missing VideoToolbox pixel pool");
            CVPixelBufferRef image = nullptr;
            check(CVPixelBufferPoolCreatePixelBuffer(nullptr, pool, &image), "pixel buffer");
            auto status = CVPixelBufferLockBaseAddress(image, 0);
            if (status == kCVReturnSuccess) {
                auto *dst = static_cast<uint8_t *>(CVPixelBufferGetBaseAddress(image));
                const auto stride = CVPixelBufferGetBytesPerRow(image);
                const auto row = cfg.width * 4;
                for (unsigned y = 0; y < cfg.height; ++y) std::memcpy(dst + stride*y, bgra + row*y, row);
                status = CVPixelBufferUnlockBaseAddress(image, 0);
            }
            const auto timestamp = CMTimeMake(index++, cfg.fps);
            if (!status) status = VTCompressionSessionEncodeFrame(session, image, timestamp,
                CMTimeMake(1, cfg.fps), nullptr, nullptr, nullptr);
            CVPixelBufferRelease(image);
            check(status, "encode");
            check(VTCompressionSessionCompleteFrames(session, timestamp), "complete");
            if (!encoded) throw std::runtime_error("VideoToolbox dropped frame");
            convert(encoded, cfg.hevc(), unit);
            CFRelease(encoded);
            encoded = nullptr;
        }
    }
};
} // namespace
std::unique_ptr<Encoder> open(const Config &config) {
    auto encoder = std::make_unique<Toolbox>(config);
    encoder->start();
    return encoder;
}
} // namespace render::video
