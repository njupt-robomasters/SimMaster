#pragma once
#include "camera.hpp"
#include "mcu/wire.hpp"

namespace sm {
struct UsbId {
    string vidPid, vendor, product, serial, user;
    bool operator==(const UsbId &) const = default;
};
struct Request {
    int sequence, ep, length;
    std::array<uint8_t,8> setup;
    Bytes data;
    size_t offset = 0;
    uint64_t serialGeneration = 0;
};
struct Transfer {
    enum State { Done, Wait, Stall } state;
    View bytes;
    bool complete = false;
    uint64_t sampleNs = 0;
    Transfer(State state = Done) : state(state) {}
    Transfer(View data, bool end = false, uint64_t sample = 0) : state(Done), bytes(data), complete(end), sampleNs(sample) {}
};
class Device {
    Strings strings;
    Bytes descriptor, configuration;
    uint8_t configured = 0;
protected:
    using Reply = std::optional<Bytes>;
    struct Setup { uint8_t type, request; uint16_t value, index, length; };
    static_assert(sizeof(Setup) == 8);
    Device(uint8_t bus, const UsbId &id);
    uint8_t add(const string &name);
    void configure(uint8_t interfaces, const Bytes &body);
    virtual Reply custom(Setup, const Bytes &) { return {}; }
    virtual void clear(uint8_t) {}
    virtual Transfer bulk(Request &request) = 0;
    virtual void reset() = 0;
    void markImageAbort() { abortedImages.fetch_add(1, std::memory_order_relaxed); }
private:
    Reply control(Setup s, const Bytes &data);
    Bytes answer;
    std::atomic<uint64_t> abortedImages{0};
public:
    const uint8_t bus;
    std::atomic<bool> attached{false};
    virtual ~Device() = default;
    Bytes describe(bool list) const;
    Transfer submit(Request &request);
    virtual void idle(bool pending) {}
    virtual void setWakeup(std::function<void()>) {}
    virtual bool pollFast() const { return false; }
    virtual bool isImageEndpoint(int) const { return false; }
    virtual string serialChannelKey(int) const { return {}; }
    uint64_t imageEpoch() const { return abortedImages.load(std::memory_order_relaxed); }
    void detach();
};
using DevicePtr = std::shared_ptr<Device>;
DevicePtr makeSerial(const UsbId &id, const Channels &channels, uint8_t bus = 2);
DevicePtr makeUvc(const UsbId &id, CameraStream &camera);
DevicePtr makeU3v(const UsbId &id, CameraStream &camera, const fs::path &xml);
class UsbServer {
    struct Connection;
    Log &log;
    Timing &timing;
    Listener listener{io()};
    std::mutex mutex;
    std::array<DevicePtr,9> devices;
    std::vector<std::unique_ptr<Connection>> connections;
    std::jthread worker;
    void handshake(Connection &connection);
public:
    UsbServer(Log &log, Timing &timing, int requested);
    ~UsbServer();
    void replace(int bus, DevicePtr device);
    void serve(Socket socket);
    int port() const { return listener.local_endpoint().port(); }
};
} // namespace sm
