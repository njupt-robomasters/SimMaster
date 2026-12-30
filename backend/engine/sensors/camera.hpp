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
    std::mutex mutex;
    struct Sample { uint64_t time; double delay; size_t bytes; };
    std::deque<Sample> images, serial;
    void sent(bool image, uint64_t sample, size_t bytes);
    void status(Json &out);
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
    uint64_t revision = 1, after = 0;
    Image mailbox;
    std::shared_ptr<CameraMapping> mapping;
    void commit();
public:
    CameraSettings settings(uint64_t *version = nullptr) const;
    void configure(const CameraSettings &value);
    void setMapping(const std::shared_ptr<CameraMapping> &next);
    void ingest(string_view packet);
    bool acquire(Image &image);
};
} // namespace sm
