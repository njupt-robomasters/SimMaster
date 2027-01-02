#include "genicam.hpp"
#include <miniz.h>
#include <pugixml.hpp>
#include <sstream>

namespace sm {
namespace {
namespace Reg {
// GenCP / USB3 Vision ABRM, SBRM, SIRM, EIRM and Manifest Table offsets.
constexpr int GenCpVersion = 0x0000;
constexpr int Manufacturer = 0x0004;
constexpr int ModelName = 0x0044;
constexpr int FamilyName = 0x0084;
constexpr int DeviceVersion = 0x00c4;
constexpr int ManufacturerInfo = 0x0104;
constexpr int SerialNumber = 0x0144;
constexpr int UserDefinedName = 0x0184;
constexpr int DeviceCapability = 0x01c4;
constexpr int MaxDeviceResponseTime = 0x01cc;
constexpr int ManifestTableAddress = 0x01d0;
constexpr int SbrmAddress = 0x01d8;
constexpr int DeviceConfig = 0x01e0;
constexpr int HeartbeatTimeout = 0x01e8;
constexpr int TimestampValue = 0x01f0;
constexpr int TimestampLatch = 0x01f8;
constexpr int TimestampIncrement = 0x01fc;
constexpr int AccessPrivilege = 0x0204;
constexpr int ProtocolEndianness = 0x0208;
constexpr int ImplementationEndianness = 0x020c;

constexpr int SbrmBase = 0x1000;
constexpr int U3vVersion = 0x1000;
constexpr int U3vCapability = 0x1004;
constexpr int MaxCmdTransfer = 0x1014;
constexpr int MaxAckTransfer = 0x1018;
constexpr int NumStreamChannels = 0x101c;
constexpr int SirmAddress = 0x1020;
constexpr int SirmLength = 0x1028;
constexpr int EirmAddress = 0x102c;
constexpr int EirmLength = 0x1034;
constexpr int CurrentSpeed = 0x1040;

constexpr int SirmInfo = 0x2000;
constexpr int SirmReqPayloadSize = 0x2008;
constexpr int SirmReqLeaderSize = 0x2010;
constexpr int SirmReqTrailerSize = 0x2014;
constexpr int SirmMaxLeaderSize = 0x2018;
constexpr int SirmMaxTrailerSize = 0x202c;
constexpr int EirmMaxEventSize = 0x2104;

constexpr int ManifestCount = 0x3000;
constexpr int ManifestGenApiVersion = 0x3008;
constexpr int ManifestSchemaVersion = 0x300c;
constexpr int ManifestFileAddress = 0x3010;
constexpr int ManifestFileSize = 0x3018;
constexpr int ManifestSha1Hash = 0x3020;
} // namespace Reg

Bytes manifest(const fs::path &path, const string &model) {
    pugi::xml_document document;
    auto input = readFile(path);
    require(document.load_buffer(input.data(), input.size()) &&
                document.document_element().attribute("ModelName").set_value(model.c_str()),
            "Missing GenICam feature graph");
    std::ostringstream output;
    document.save(output, "  ");
    string text = output.str(), name = model;
    for (auto &c : name) if (!std::isalnum(uint8_t(c)) && c != '-' && c != '_') c = '_';
    name += ".xml";
    mz_zip_archive archive{};
    void *bytes = nullptr;
    size_t length = 0;
    // GenTL consumers can read the local header before reaching the ZIP directory.
    auto read = [](void *source, mz_uint64 offset, void *dest, size_t n) -> size_t {
        const auto &data = *static_cast<string *>(source);
        if (offset >= data.size()) return 0;
        n = std::min(n, data.size() - size_t(offset));
        std::memcpy(dest, data.data() + offset, n);
        return n;
    };
    bool ok = mz_zip_writer_init_heap(&archive, 0, 0) &&
              mz_zip_writer_add_read_buf_callback(&archive, name.c_str(), read, &text, text.size(), nullptr, nullptr, 0,
                  6 | MZ_ZIP_FLAG_WRITE_HEADER_SET_SIZE, nullptr, 0, nullptr, 0) &&
              mz_zip_writer_finalize_heap_archive(&archive, &bytes, &length);
    mz_zip_writer_end(&archive);
    require(ok, "GenICam XML compression failed");
    std::unique_ptr<uint8_t, decltype(&mz_free)> buffer(static_cast<uint8_t *>(bytes), mz_free);
    return {buffer.get(), buffer.get() + length};
}
} // namespace

Genicam::Genicam(const UsbId &id, CameraStream &stream, const fs::path &path) : camera(stream) {
    auto archive = manifest(path, id.product);
    memory.resize(xml + archive.size());
    auto text = [&](int address, string_view s) {
        std::memcpy(memory.data() + address, s.data(), std::min<size_t>(63, s.size()));
    };
    set(Reg::GenCpVersion, 0x00010002);
    text(Reg::Manufacturer, id.vendor);
    text(Reg::ModelName, id.product);
    text(Reg::FamilyName, "SimMaster");
    text(Reg::DeviceVersion, "1.0.0");
    text(Reg::ManufacturerInfo, "SimMaster virtual industrial camera");
    text(Reg::SerialNumber, id.serial);
    text(Reg::UserDefinedName, id.user);

    set(Reg::DeviceCapability, 0xf0d);
    set(Reg::MaxDeviceResponseTime, 500);
    set(Reg::ManifestTableAddress, Reg::ManifestCount);
    set(Reg::SbrmAddress, Reg::SbrmBase);
    set(Reg::HeartbeatTimeout, 3000);
    set(Reg::TimestampIncrement, 1);
    set(Reg::ProtocolEndianness, -1);
    set(Reg::ImplementationEndianness, -1);

    set(Reg::U3vVersion, 0x00010002);
    set(Reg::U3vCapability, 3);
    set(Reg::MaxCmdTransfer, maxTransfer);
    set(Reg::MaxAckTransfer, maxTransfer);
    set(Reg::NumStreamChannels, 1);
    set(Reg::SirmAddress, Reg::SirmInfo);
    set(Reg::SirmLength, 0x30);
    set(Reg::EirmAddress, Events);
    set(Reg::EirmLength, 12);
    set(Reg::CurrentSpeed, 8);

    set(Reg::SirmInfo, 10 << 24);
    set(Reg::SirmReqLeaderSize, 52);
    set(Reg::SirmReqTrailerSize, 32);
    set(Reg::SirmMaxLeaderSize, 1024);
    set(Reg::SirmMaxTrailerSize, 1024);
    set(Reg::EirmMaxEventSize, 1024);

    set(Reg::ManifestCount, 1);
    set(Reg::ManifestGenApiVersion, 0x01000000);
    set(Reg::ManifestSchemaVersion, 0x01010400);
    set(Reg::ManifestFileAddress, xml);
    set<uint64_t>(Reg::ManifestFileSize, archive.size());
    auto hash = sha1(archive);
    std::copy(hash.begin(), hash.end(), memory.begin() + Reg::ManifestSha1Hash);
    std::copy(archive.begin(), archive.end(), memory.begin() + xml);

    set(Format, Pixels::Bayer);
    set(RateEnable, 1);
    refresh();
}

void Genicam::refresh() {
    auto config = camera.settings();
    set(Width, config.width);
    set(Height, config.height);
    if (get(RateEnable)) set(Rate, float(config.fps));
    set(Exposure, float(config.exposureUs));
    set(Gain, float(config.gainDb));
    set(Measured, streaming() ? rate : 0.f);
    if (bool(get(AutoExposure)) != config.automatic) set(AutoExposure, config.automatic ? 2 : 0);
    int bytes = config.width * config.height * ((get(Format) >> 16) & 255) / 8;
    set(Reg::SirmReqPayloadSize, bytes);
    set(Payload, bytes);
}

uint16_t Genicam::read(uint64_t address, std::span<uint8_t> result) {
    if (address > memory.size() - result.size()) return 0x8003;
    if (address < xml) refresh();
    std::copy_n(memory.data() + address, result.size(), result.data());
    return 0;
}

uint16_t Genicam::write(uint64_t address, View data) {
    if (address > memory.size() - data.size()) return 0x8003;
    if (data.empty()) return 0x8002;
    auto within = [&](int start, int end) { return address >= uint64_t(start) && address + data.size() <= uint64_t(end); };
    if (within(Reg::UserDefinedName, Reg::DeviceCapability) ||
        within(Reg::DeviceConfig, Reg::HeartbeatTimeout + 4) ||
        within(0x100c, 0x1014) ||
        within(Reg::SirmMaxLeaderSize, Reg::SirmMaxTrailerSize + 4)) {
        std::copy(data.begin(), data.end(), memory.data() + address);
        return 0;
    }
    if (data.size() != 4) return 0x8002;
    int value = load<int>(data.data());
    auto number = load<float>(data.data());
    auto config = camera.settings();
    switch (address) {
    case Reg::TimestampLatch:
        if (value & 1) set(Reg::TimestampValue, timestamp);
        return 0;
    case Reg::AccessPrivilege:
        break;
    case Stream:
    case Acquisition:
    case Events:
    case Test:
        if (unsigned(value) > 1) return 0x8002;
        break;
    case Format:
        if (Pixels(value) != Pixels::Bayer && Pixels(value) != Pixels::Mono &&
            Pixels(value) != Pixels::Rgb && Pixels(value) != Pixels::Bgr) return 0x8002;
        config.bayer = Pixels(value) == Pixels::Bayer;
        break;
    case Width:
        config.width = value;
        break;
    case Height:
        config.height = value;
        break;
    case Exposure:
        config.exposureUs = number;
        break;
    case Gain:
        config.gainDb = number;
        break;
    case Rate:
        if (!(number >= 10 && number <= 240)) return 0x8002;
        if (get(RateEnable)) config.fps = int(std::round(number));
        break;
    case RateEnable:
        if (unsigned(value) > 1) return 0x8002;
        config.fps = value ? int(std::round(load<float>(&memory[Rate]))) : 240;
        break;
    case AutoExposure:
    case AutoGain:
        if (unsigned(value) > 2) return 0x8002;
        if (address == AutoExposure) config.automatic = value != 0;
        lastAdjustment = 0;
        break;
    case BalanceWhite:
        if (unsigned(value) > 2) return 0x8002;
        // Standard Hikvision/GenICam node placeholder: keep readable/writable for SDK
        // compatibility without clearing the auto-exposure timer or stream state.
        set(int(address), value);
        return 0;
    default:
        return 0x8004;
    }
    if (!config.valid()) return 0x8002;
    set(int(address), value);
    config.streaming = streaming();
    camera.configure(config, /*urgent=*/true);
    return 0;
}

bool Genicam::event() {
    if (!get(Events) || !get(Test)) return false;
    set(Test, 0);
    return true;
}

void Genicam::reset() {
    set(Stream, 0);
    set(Acquisition, 0);
    set(Events, 0);
    set(Test, 0);
    set(Reg::AccessPrivilege, 0);
    window = lastAdjustment = frames = 0;
    rate = 0;
    auto config = camera.settings();
    config.streaming = false;
    camera.configure(config, /*urgent=*/true);
}

void Genicam::meter(const Image &image) {
    auto now = nowNs();
    if (!window) window = now;
    ++frames;
    if (now - window >= 500'000'000ULL) {
        rate = float(frames * 1.e9 / (now - window));
        frames = 0;
        window = now;
    }
    timestamp = image.stamp;
    int exposure = get(AutoExposure), gain = get(AutoGain);
    if ((!exposure && !gain) || now - lastAdjustment < 100'000'000ULL || image.type == Pixels::Mjpeg) return;
    lastAdjustment = now;
    int w = image.width, h = image.height, sum = 0, count = 0;
    for (int y = 0; y < h; y += 2 * ((h + 127) / 128)) {
        for (int x = 0; x < w; x += 2 * ((w + 127) / 128)) {
            auto p = image.data.data();
            if (image.type == Pixels::Bayer) {
                p += y * w + x;
                sum += 77 * p[0] + 75 * (p[1] + p[w]) + 29 * p[w + 1];
            } else {
                p += (y * w + x) * 4;
                int red = image.type == Pixels::Rgba ? 0 : 2;
                sum += 77 * p[red] + 150 * p[1] + 29 * p[2 - red];
            }
            ++count;
        }
    }
    if (!count) return;
    auto config = camera.settings();
    double correction = std::clamp(96. / std::max(1., sum / (256. * count)), .5, 2.);
    if (std::abs(1 - correction) > .03) {
        auto previous = config.exposureUs;
        if (exposure) config.exposureUs = std::clamp(previous * correction, 10., 1.e6);
        if (gain) config.gainDb = std::clamp(config.gainDb + 20 * std::log10(correction * previous / config.exposureUs), 0., 48.);
    }
    if (exposure == 1) {
        set(AutoExposure, 0);
        config.automatic = false;
    }
    if (gain == 1) set(AutoGain, 0);
    // Hot imaging parameter update: never flush mailbox frames or force 10 Hz WS broadcasts.
    camera.configure(config, /*urgent=*/false);
}
} // namespace sm
