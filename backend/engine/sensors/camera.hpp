#pragma once
#include "core/system.hpp"
#include "camera_link.hpp"

namespace sm {
struct CameraSettings {
    int width = 1440, height = 1080, fps = 120;
    double exposureUs = 2000, gainDb = 0;
    bool automatic = false, streaming = false, bayer = true;
    bool operator==(const CameraSettings &) const = default;
    bool valid() const;
};

struct Timing {
    struct Report {
        std::optional<double> cameraLatencyMs;
        std::optional<double> imuLatencyMs;
        std::optional<double> imageImuDeltaMs;
        double cameraMeasuredFps = 0;
        double cameraBandwidthMbps = 0;
    };
    struct Sample { uint64_t time; double delay; size_t bytes; };
    std::mutex mutex;
    std::deque<Sample> images;
    std::map<string, std::deque<Sample>> serialByChannel;
    uint64_t imageWindowStartNs = 0;
    void sentImage(uint64_t sample, size_t bytes);
    void sentSerial(const string &channelKey, uint64_t sample, size_t bytes);
    Report snapshot(bool cameraStreaming, const Strings &openedSerialKeys);
};

enum class Pixels : uint32_t {
    Mjpeg = 1, Rgba = 3, Bgra = 5, Yuy2 = 6, Mono = 0x01080001, Bayer = 0x01080009,
    Rgb = 0x02180014, Bgr = 0x02180015
};

struct Image {
    int width = 0, height = 0;
    uint64_t stamp = 0, sampleNs = 0;
    Pixels type = Pixels::Bgra;
    View data;
    Bytes browser;
    CameraSlot *slot = nullptr;
    std::shared_ptr<CameraMapping> storage;
    Image() = default;
    Image(const Image &) = delete;
    Image &operator=(const Image &) = delete;
    Image(Image &&other) noexcept;
    Image &operator=(Image &&other) noexcept;
    void release();
    ~Image() { release(); }
};

class Converter {
    void *compress = nullptr, *decompress = nullptr;
    Bytes decoded, output;
public:
    ~Converter();
    View convert(const Image &image, Pixels format);
};

class CameraStream {
    mutable std::mutex gate;
    CameraSettings config;
    uint64_t revision = 1, urgentRev = 1, after = 0;
    Image mailbox;
    std::shared_ptr<CameraMapping> mapping;
    std::function<void()> wakeup;
    void commit(bool streamOrGeometryChanged, bool urgent);
public:
    CameraSettings settings(uint64_t *version = nullptr, uint64_t *urgent = nullptr) const;
    void configure(const CameraSettings &value, bool urgent = true);
    void setMapping(const std::shared_ptr<CameraMapping> &next);
    void setWakeup(std::function<void()> callback);
    bool usesSharedMemory() const;
    void ingest(string_view packet);
    bool acquire(Image &image);
};
} // namespace sm
