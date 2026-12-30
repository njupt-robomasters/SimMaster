#include "camera.hpp"
#include <turbojpeg.h>

namespace sm {
bool CameraSettings::valid() const {
    return width >= 64 && width <= 1440 && height >= 64 && height <= 1080 && !(width&1) && !(height&1) &&
        fps >= 10 && fps <= 240 && exposureUs >= 10 && exposureUs <= 1000000 && gainDb >= 0 && gainDb <= 48;
}
void Timing::sent(bool image, uint64_t sample, size_t bytes) {
    uint64_t now = nowNs();
    std::lock_guard lock(mutex);
    auto &entries = image ? images : serial;
    entries.push_back({now, sample && sample <= now ? (now-sample)*1.e-6 : -1.,bytes});
    while (entries.size() > 4096) entries.pop_front();
}
void Timing::status(Json &out) {
    std::lock_guard lock(mutex);
    const auto now = nowNs();
    auto mean = [now](auto &samples) -> Json {
        while (!samples.empty() && samples.front().time + 1000000000 < now) samples.pop_front();
        double sum = 0;
        int n = 0;
        for (auto &sample : samples) if (sample.delay >= 0) { sum += sample.delay; ++n; }
        return n ? Json(sum/n) : Json(nullptr);
    };
    if (!out.at("cameraLiveSettings").at("streaming").get<bool>()) images.clear();
    auto &nodes = out.at("serialNodes");
    if (std::none_of(nodes.begin(),nodes.end(),[](auto &node){return node.at("opened")==true;})) serial.clear();
    auto camera = mean(images), imu = mean(serial);
    out["cameraLatencyMs"] = camera;
    out["imuLatencyMs"] = imu;
    out["imageImuDeltaMs"] = camera.is_number() && imu.is_number() ? Json(camera.get<double>()-imu.get<double>()) : Json(nullptr);
    out["cameraMeasuredFps"] = images.size();
    size_t bytes = 0;
    for (auto &sample : images) bytes += sample.bytes;
    out["cameraBandwidthMbps"] = bytes*8.e-6;
}
void Image::release() {
    if (slot) slot->state = CameraSlot::Free;
    slot = nullptr;
    storage.reset();
    data = {};
}
CameraSettings CameraStream::settings(uint64_t *version) const {
    std::lock_guard lock(gate);
    if (version) *version = revision;
    return config;
}
void CameraStream::configure(const CameraSettings &value) {
    require(value.valid(), "Invalid camera settings");
    std::lock_guard lock(gate);
    if (value == config) return;
    config = value;
    commit();
}
void CameraStream::setMapping(const std::shared_ptr<CameraMapping> &next) {
    std::lock_guard lock(gate);
    if (mapping == next) return;
    if (mapping) mapping->get<CameraLink>()->control.publish({});
    mapping = next;
    commit();
}
void CameraStream::commit() {
    ++revision;
    after = nowNs();
    mailbox.data = {};
    if (mapping) {
        CameraControl control{uint32_t(config.width),uint32_t(config.height),config.streaming ? uint32_t(config.fps) : 0,
            uint32_t(config.bayer),float(config.exposureUs),float(config.gainDb)};
        mapping->get<CameraLink>()->control.publish(control);
    }
}
void CameraStream::ingest(string_view packet) {
    std::lock_guard lock(gate);
    if (mapping) return;
    auto p = reinterpret_cast<const uint8_t *>(packet.data());
    require(packet.size() >= 32 && load<uint32_t>(p) == 0x534d4943 && load<uint32_t>(p+28) == packet.size()-32,
            "Invalid SMIC header");
    int w = load<int>(p+8), h = load<int>(p+12), codec = load<int>(p+4);
    require(w > 0 && h > 0 && w <= 1440 && h <= 1080 && codec >= 1 && codec <= 4, "Invalid SMIC format");
    size_t count = packet.size()-32;
    require(count && (codec != 3 || count == w*h*4) && (codec != 4 || count == w*h), "Invalid SMIC length");
    if (!config.streaming || w != config.width || h != config.height || codec == 2) return;
    mailbox.type = codec == 4 ? Pixels::Bayer : Pixels(codec);
    mailbox.stamp = load<uint64_t>(p+16);
    mailbox.browser.assign(p+32,p+32+count);
    mailbox.data = mailbox.browser;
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
        out.data = View(slot->pixels,size_t(config.width)*config.height*(slot->bayer ? 1 : 4));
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
    const size_t count = size_t(w)*h;
    auto data = image.data;
    if (format == image.type) return data;
    if (image.type == Pixels::Mjpeg) {
        if (!decompress) decompress = tj3Init(TJINIT_DECOMPRESS);
        if (!decompress || tj3DecompressHeader(decompress,data.data(),data.size()) < 0 ||
            tj3Get(decompress,TJPARAM_JPEGWIDTH) != w || tj3Get(decompress,TJPARAM_JPEGHEIGHT) != h) return {};
        decoded.resize(count*4);
        if (tj3Decompress8(decompress,data.data(),data.size(),decoded.data(),0,TJPF_BGRA) < 0) return {};
        data = decoded;
    } else if (image.type == Pixels::Bayer) {
        decoded.resize(count*4);
        for (int y=0; y<h; y+=2) for (int x=0; x<w; x+=2) {
            int at = y*w+x;
            auto g = uint8_t((int(data[at+1])+data[at+w])/2);
            for (auto i : {at,at+1,at+w,at+w+1}) {
                decoded[4*i] = data[at+w+1]; decoded[4*i+1] = g; decoded[4*i+2] = data[at]; decoded[4*i+3] = 255;
            }
        }
        data = decoded;
    }
    const bool rgba = image.type == Pixels::Rgba;
    if (format == Pixels::Mjpeg) {
        if (!compress) {
            compress = tj3Init(TJINIT_COMPRESS);
            if (!compress) throw std::runtime_error("Cannot initialize libjpeg-turbo");
            tj3Set(compress,TJPARAM_NOREALLOC,1);
            tj3Set(compress,TJPARAM_SUBSAMP,TJSAMP_420);
            tj3Set(compress,TJPARAM_QUALITY,89);
        }
        size_t bytes = tj3JPEGBufSize(w,h,TJSAMP_420);
        output.resize(bytes);
        auto ptr = output.data();
        require(!tj3Compress8(compress,data.data(),w,0,h,rgba ? TJPF_RGBA : TJPF_BGRA,&ptr,&bytes),"MJPEG compression failed");
        return View(ptr,bytes);
    }
    const bool rgb = format == Pixels::Rgb || format == Pixels::Bgr;
    output.resize(count*(rgb ? 3 : format == Pixels::Yuy2 ? 2 : 1));
    const int red = rgba ? 0 : 2, blue = 2-red;
    auto clamp = [](int v) { return uint8_t(std::clamp(v,0,255)); };
    for (int y=0; y<h; ++y) for (int x=0; x<w; ++x) {
        int i = y*w+x;
        auto p = data.data()+i*4;
        int r = p[red], g = p[1], b = p[blue];
        if (format == Pixels::Bayer) output[i] = ((y^x)&1) ? g : (y&1) ? b : r;
        else if (format == Pixels::Mono) output[i] = (77*r+150*g+29*b+128)>>8;
        else if (rgb) {
            output[3*i] = format == Pixels::Rgb ? r : b;
            output[3*i+1] = g;
            output[3*i+2] = format == Pixels::Rgb ? b : r;
        } else {
            output[2*i] = clamp(((66*r+129*g+25*b+128)>>8)+16);
            if (!(x&1)) {
                r = (r+p[4+red])/2; g = (g+p[5])/2; b = (b+p[4+blue])/2;
                output[2*i+1] = clamp(((-38*r-74*g+112*b+128)>>8)+128);
                output[2*i+3] = clamp(((112*r-94*g-18*b+128)>>8)+128);
            }
        }
    }
    return output;
}
} // namespace sm
