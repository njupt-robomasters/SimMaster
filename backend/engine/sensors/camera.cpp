#include "camera.hpp"
#include <turbojpeg.h>

namespace sm {
bool CameraSettings::valid() const {
    return width >= 64 && width <= 1440 && height >= 64 && height <= 1080 && !(width & 1) && !(height & 1) &&
           fps >= 10 && fps <= 240 && exposureUs >= 10 && exposureUs <= 1000000 && gainDb >= 0 && gainDb <= 48;
}

void Timing::sentImage(uint64_t sample, size_t bytes) {
    const uint64_t now = nowNs();
    std::lock_guard lock(mutex);
    if (images.empty() && !imageWindowStartNs) imageWindowStartNs = now;
    images.push_back({now, sample && sample <= now ? (now - sample) * 1.e-6 : -1., bytes});
    while (images.size() > 4096) images.pop_front();
}

void Timing::sentSerial(const string &channelKey, uint64_t sample, size_t bytes) {
    const uint64_t now = nowNs();
    std::lock_guard lock(mutex);
    auto &entries = serialByChannel[channelKey];
    entries.push_back({now, sample && sample <= now ? (now - sample) * 1.e-6 : -1., bytes});
    while (entries.size() > 4096) entries.pop_front();
}

Timing::Report Timing::snapshot(bool cameraStreaming, const Strings &openedSerialKeys) {
    std::lock_guard lock(mutex);
    const auto now = nowNs();
    auto pruneAndMean = [now](std::deque<Sample> &samples) -> std::optional<double> {
        while (!samples.empty() && samples.front().time + 1'000'000'000ULL < now) samples.pop_front();
        double sum = 0;
        int n = 0;
        for (const auto &sample : samples) {
            if (sample.delay >= 0) {
                sum += sample.delay;
                ++n;
            }
        }
        return n ? std::optional<double>(sum / n) : std::nullopt;
    };

    if (!cameraStreaming) {
        images.clear();
        imageWindowStartNs = 0;
    }
    std::set<string> opened(openedSerialKeys.begin(), openedSerialKeys.end());
    std::erase_if(serialByChannel, [&](const auto &item) { return !opened.contains(item.first); });

    Report report;
    report.cameraLatencyMs = pruneAndMean(images);
    for (const auto &key : openedSerialKeys) {
        auto it = serialByChannel.find(key);
        if (it == serialByChannel.end()) continue;
        if (auto avg = pruneAndMean(it->second)) {
            report.imuLatencyMs = *avg;
            break;
        }
    }
    if (report.cameraLatencyMs && report.imuLatencyMs)
        report.imageImuDeltaMs = *report.cameraLatencyMs - *report.imuLatencyMs;

    if (!images.empty()) {
        const uint64_t start = imageWindowStartNs ? imageWindowStartNs : images.front().time;
        const double windowSec = std::clamp(double(now >= start ? now - start : 0) * 1e-9, 0.25, 1.0);
        size_t bytes = 0;
        for (const auto &sample : images) bytes += sample.bytes;
        report.cameraMeasuredFps = double(images.size()) / windowSec;
        report.cameraBandwidthMbps = double(bytes) * 8.e-6 / windowSec;
    }
    return report;
}

Image::Image(Image &&other) noexcept
    : width(std::exchange(other.width, 0)),
      height(std::exchange(other.height, 0)),
      stamp(std::exchange(other.stamp, 0)),
      sampleNs(std::exchange(other.sampleNs, 0)),
      type(other.type),
      slot(std::exchange(other.slot, nullptr)),
      storage(std::move(other.storage)) {
    const bool ownsBrowser = !other.browser.empty() && other.data.data() == other.browser.data();
    browser = std::move(other.browser);
    data = ownsBrowser ? View(browser) : std::exchange(other.data, View{});
    other.data = {};
}

Image &Image::operator=(Image &&other) noexcept {
    if (this == &other) return *this;
    release();
    width = std::exchange(other.width, 0);
    height = std::exchange(other.height, 0);
    stamp = std::exchange(other.stamp, 0);
    sampleNs = std::exchange(other.sampleNs, 0);
    type = other.type;
    slot = std::exchange(other.slot, nullptr);
    storage = std::move(other.storage);
    const bool ownsBrowser = !other.browser.empty() && other.data.data() == other.browser.data();
    browser = std::move(other.browser);
    data = ownsBrowser ? View(browser) : std::exchange(other.data, View{});
    other.data = {};
    return *this;
}

void Image::release() {
    if (slot) slot->state = CameraSlot::Free;
    slot = nullptr;
    storage.reset();
    data = {};
}

CameraSettings CameraStream::settings(uint64_t *version, uint64_t *urgent) const {
    std::lock_guard lock(gate);
    if (version) *version = revision;
    if (urgent) *urgent = urgentRev;
    return config;
}

void CameraStream::configure(const CameraSettings &value, bool urgent) {
    require(value.valid(), "Invalid camera settings");
    std::function<void()> notify;
    {
        std::lock_guard lock(gate);
        if (value == config) return;
        const bool streamOrGeometryChanged =
            value.width != config.width || value.height != config.height ||
            value.bayer != config.bayer || value.streaming != config.streaming;
        config = value;
        commit(streamOrGeometryChanged, urgent || streamOrGeometryChanged);
        notify = wakeup;
    }
    if (notify) notify();
}

void CameraStream::setMapping(const std::shared_ptr<CameraMapping> &next) {
    std::function<void()> notify;
    {
        std::lock_guard lock(gate);
        if (mapping == next) return;
        if (mapping) mapping->get<CameraLink>()->control.publish({});
        mapping = next;
        commit(/*streamOrGeometryChanged=*/true, /*urgent=*/true);
        notify = wakeup;
    }
    if (notify) notify();
}

void CameraStream::setWakeup(std::function<void()> callback) {
    std::lock_guard lock(gate);
    wakeup = std::move(callback);
}

bool CameraStream::usesSharedMemory() const {
    std::lock_guard lock(gate);
    return mapping != nullptr && config.streaming;
}

void CameraStream::commit(bool streamOrGeometryChanged, bool urgent) {
    ++revision;
    if (urgent) ++urgentRev;
    if (streamOrGeometryChanged) {
        after = nowNs();
        mailbox.data = {};
    }
    if (mapping) {
        CameraControl control{uint32_t(config.width), uint32_t(config.height), config.streaming ? uint32_t(config.fps) : 0,
                              uint32_t(config.bayer), float(config.exposureUs), float(config.gainDb)};
        mapping->get<CameraLink>()->control.publish(control);
    }
}

void CameraStream::ingest(string_view packet) {
    std::function<void()> notify;
    {
        std::lock_guard lock(gate);
        if (mapping) return;
        auto p = reinterpret_cast<const uint8_t *>(packet.data());
        require(packet.size() >= 32 && load<uint32_t>(p) == 0x534d4943 && load<uint32_t>(p + 28) == packet.size() - 32,
                "Invalid SMIC header");
        int w = load<int>(p + 8), h = load<int>(p + 12), codec = load<int>(p + 4);
        require(w > 0 && h > 0 && w <= 1440 && h <= 1080 && codec >= 1 && codec <= 4, "Invalid SMIC format");
        size_t count = packet.size() - 32;
        require(count && (codec != 3 || count == size_t(w) * h * 4) && (codec != 4 || count == size_t(w) * h),
                "Invalid SMIC length");
        if (!config.streaming || w != config.width || h != config.height || codec == 2) return;
        mailbox.type = codec == 4 ? Pixels::Bayer : Pixels(codec);
        mailbox.stamp = load<uint64_t>(p + 16);
        mailbox.browser.assign(p + 32, p + 32 + count);
        mailbox.data = mailbox.browser;
        notify = wakeup;
    }
    if (notify) notify();
}

bool CameraStream::acquire(Image &out) {
    std::lock_guard lock(gate);
    if (!config.streaming) return false;
    out.release();
    out.width = config.width;
    out.height = config.height;
    if (mapping) {
        auto slot = mapping->get<CameraLink>()->take();
        if (!slot) return false;
        auto stamp = slot->sampleNs & ~noPhysicalSample;
        if (stamp < after || slot->width != config.width || slot->height != config.height) {
            slot->state = CameraSlot::Free;
            return false;
        }
        out.slot = slot;
        out.storage = mapping;
        out.stamp = stamp;
        out.sampleNs = (slot->sampleNs & noPhysicalSample) ? 0 : stamp;
        out.type = slot->bayer ? Pixels::Bayer : Pixels::Bgra;
        out.data = View(slot->pixels, size_t(config.width) * config.height * (slot->bayer ? 1 : 4));
    } else {
        if (mailbox.data.empty()) return false;
        out.browser.swap(mailbox.browser);
        out.data = out.browser;
        out.type = mailbox.type;
        out.stamp = mailbox.stamp;
        out.sampleNs = 0; // A browser timestamp has no host steady-clock epoch.
        mailbox.data = {};
    }
    return true;
}

Converter::~Converter() {
    if (compress) tj3Destroy(compress);
    if (decompress) tj3Destroy(decompress);
}

View Converter::convert(const Image &image, Pixels format) {
    const int w = image.width, h = image.height;
    if (w <= 0 || h <= 0 || (w & 1) || (h & 1) || image.data.empty()) return {};
    const size_t count = size_t(w) * h;
    auto data = image.data;
    if (format == image.type) return data;

    if (image.type == Pixels::Mjpeg) {
        if (!decompress) decompress = tj3Init(TJINIT_DECOMPRESS);
        if (!decompress || tj3DecompressHeader(decompress, data.data(), data.size()) < 0 ||
            tj3Get(decompress, TJPARAM_JPEGWIDTH) != w || tj3Get(decompress, TJPARAM_JPEGHEIGHT) != h) return {};
        decoded.resize(count * 4);
        if (tj3Decompress8(decompress, data.data(), data.size(), decoded.data(), 0, TJPF_BGRA) < 0) return {};
        data = decoded;
    } else if (image.type == Pixels::Bayer) {
        require(data.size() >= count, "Truncated Bayer image");
        decoded.resize(count * 4);
        for (int y = 0; y < h; y += 2) {
            for (int x = 0; x < w; x += 2) {
                const int at = y * w + x;
                const auto g = uint8_t((int(data[at + 1]) + data[at + w]) / 2);
                for (auto i : {at, at + 1, at + w, at + w + 1}) {
                    decoded[4 * i] = data[at + w + 1];
                    decoded[4 * i + 1] = g;
                    decoded[4 * i + 2] = data[at];
                    decoded[4 * i + 3] = 255;
                }
            }
        }
        data = decoded;
    } else if (image.type == Pixels::Rgba || image.type == Pixels::Bgra) {
        require(data.size() >= count * 4, "Truncated 32-bit image");
    } else {
        throw std::invalid_argument("Unsupported source pixel format");
    }

    const bool rgba = image.type == Pixels::Rgba;
    if (format == Pixels::Mjpeg) {
        if (!compress) {
            compress = tj3Init(TJINIT_COMPRESS);
            if (!compress) throw std::runtime_error("Cannot initialize libjpeg-turbo");
            tj3Set(compress, TJPARAM_NOREALLOC, 1);
            tj3Set(compress, TJPARAM_SUBSAMP, TJSAMP_420);
            tj3Set(compress, TJPARAM_QUALITY, 89);
        }
        size_t bytes = tj3JPEGBufSize(w, h, TJSAMP_420);
        output.resize(bytes);
        auto ptr = output.data();
        require(!tj3Compress8(compress, data.data(), w, 0, h, rgba ? TJPF_RGBA : TJPF_BGRA, &ptr, &bytes),
                "MJPEG compression failed");
        return View(ptr, bytes);
    }

    const int red = rgba ? 0 : 2;
    const int blue = 2 - red;
    auto clamp8 = [](int v) { return uint8_t(std::clamp(v, 0, 255)); };

    switch (format) {
    case Pixels::Bayer:
        output.resize(count);
        for (int y = 0; y < h; ++y) {
            for (int x = 0; x < w; ++x) {
                const int i = y * w + x;
                const auto *p = data.data() + i * 4;
                output[i] = ((y ^ x) & 1) ? p[1] : (y & 1) ? p[blue] : p[red];
            }
        }
        return output;
    case Pixels::Mono:
        output.resize(count);
        for (size_t i = 0; i < count; ++i) {
            const auto *p = data.data() + i * 4;
            output[i] = uint8_t((77 * p[red] + 150 * p[1] + 29 * p[blue] + 128) >> 8);
        }
        return output;
    case Pixels::Rgb:
    case Pixels::Bgr:
        output.resize(count * 3);
        for (size_t i = 0; i < count; ++i) {
            const auto *p = data.data() + i * 4;
            output[3 * i] = format == Pixels::Rgb ? p[red] : p[blue];
            output[3 * i + 1] = p[1];
            output[3 * i + 2] = format == Pixels::Rgb ? p[blue] : p[red];
        }
        return output;
    case Pixels::Rgba:
    case Pixels::Bgra:
        output.resize(count * 4);
        for (size_t i = 0; i < count; ++i) {
            const auto *p = data.data() + i * 4;
            output[4 * i] = format == Pixels::Rgba ? p[red] : p[blue];
            output[4 * i + 1] = p[1];
            output[4 * i + 2] = format == Pixels::Rgba ? p[blue] : p[red];
            output[4 * i + 3] = p[3];
        }
        return output;
    case Pixels::Yuy2:
        output.resize(count * 2);
        for (int y = 0; y < h; ++y) {
            for (int x = 0; x < w; ++x) {
                const int i = y * w + x;
                const auto *p = data.data() + i * 4;
                int r = p[red], g = p[1], b = p[blue];
                output[2 * i] = clamp8(((66 * r + 129 * g + 25 * b + 128) >> 8) + 16);
                if (!(x & 1)) {
                    r = (r + p[4 + red]) / 2;
                    g = (g + p[5]) / 2;
                    b = (b + p[4 + blue]) / 2;
                    output[2 * i + 1] = clamp8(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128);
                    output[2 * i + 3] = clamp8(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128);
                }
            }
        }
        return output;
    default:
        throw std::invalid_argument("Unsupported target pixel format");
    }
}
} // namespace sm
