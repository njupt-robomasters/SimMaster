#pragma once
#include "usb.hpp"

namespace sm {
class Genicam {
    static constexpr int xml = 0x10000;
    CameraStream &camera;
    Bytes memory;
    uint64_t lastAdjustment = 0;
    float rate = 0;
    uint64_t window = 0;
    unsigned frames = 0;
    template<class T> void set(int address, T value) { store(memory.data()+address,value); }
    void refresh();
public:
    static constexpr int maxTransfer = 65536;
    enum : int { Width = 0x4000, Height = 0x4004, Format = 0x4008, Rate = 0x400c, RateEnable = 0x4010,
        Exposure = 0x4014, Gain = 0x4018, AutoExposure = 0x401c, AutoGain = 0x4020, Acquisition = 0x4024,
        Payload = 0x4028, Measured = 0x402c, BalanceWhite = 0x4030, Stream = 0x2004, Events = 0x2100, Test = 0x2108 };
    uint64_t timestamp = 0;
    Genicam(const UsbId &identity, CameraStream &camera, const fs::path &path);
    int get(int address) const { return load<int>(memory.data()+address); }
    bool streaming() const { return get(Stream) && get(Acquisition); }
    Pixels format() const { return Pixels(get(Format)); }
    bool event();
    void meter(const Image &image);
    void reset();
    uint16_t read(uint64_t address, std::span<uint8_t> result);
    uint16_t write(uint64_t address, View data);
};
} // namespace sm
