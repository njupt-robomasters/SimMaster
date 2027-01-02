#pragma once
#include "core/log.hpp"
#include "core/process.hpp"
#include "core/socket.hpp"

namespace sm {
struct Packet {
    Bytes bytes;
    template<class T> void put(T value) {
        size_t offset = bytes.size();
        bytes.resize(offset + sizeof(value));
        store(bytes.data() + offset, value);
    }
    void append(View data) { bytes.insert(bytes.end(), data.begin(), data.end()); }
    void text(string_view text) {
        auto size = text.size();
        while (size >= 128) { put<uint8_t>(uint8_t(size | 128)); size >>= 7; }
        put<uint8_t>(uint8_t(size));
        bytes.insert(bytes.end(), text.begin(), text.end());
    }
};
struct Cursor {
    View bytes;
    View take(size_t length) {
        if (length > bytes.size()) throw std::runtime_error("Truncated MCU packet");
        auto data = bytes.first(length);
        bytes = bytes.subspan(length);
        return data;
    }
    template<class T> T get() { return load<T>(take(sizeof(T)).data()); }
    string text() {
        size_t length = 0;
        for (int shift = 0; shift <= 21; shift += 7) {
            auto byte = get<uint8_t>();
            length |= size_t(byte & 127) << shift;
            if (byte < 128) {
                auto span = take(length);
                return {reinterpret_cast<const char *>(span.data()), length};
            }
        }
        throw std::runtime_error("Invalid MCU string");
    }
    void finish() { if (!bytes.empty()) throw std::runtime_error("Unexpected MCU payload"); }
};
struct Serial {
    string endpoint;
    Bytes bytes;
    uint64_t timeNs = 0;
};
struct Frame {
    string bus;
    uint64_t timeUs = 0;
    uint32_t id = 0;
    bool extended = false;
    uint8_t size = 8;
    std::array<uint8_t, 8> data{};
};
using Frames = std::vector<Frame>;
using Uarts = std::vector<Serial>;
using Vec = std::array<double, 3>;
struct Imu { Vec force{}, gyro{}; };
struct Cdc {
    const string board;
    const uint8_t endpoint;
    struct Chunk { Bytes data; uint64_t sampleNs; bool complete; };
    static constexpr size_t maxBytes = 256 * 1024;
    mutable std::mutex mutex;
    Json descriptor;
    bool connected = false;
    uint64_t accepted = 0, delivered = 0;
    explicit Cdc(string id, uint8_t index) : board(std::move(id)), endpoint(index) {}
    void setWakeup(std::function<void()> callback);
    void connect(bool active);
    void request(Packet &packet);
    void reply(Cursor &input, uint64_t tick, std::span<const uint64_t> stamps);
    bool write(View data);
    std::optional<Chunk> read(size_t maxLength);
private:
    size_t generation = 0, sent = 0, inFlight = 0, queued = 0;
    std::deque<uint8_t> toBoard;
    std::deque<Chunk> fromBoard;
    std::function<void()> wakeup;
};
using Channels = std::vector<std::shared_ptr<Cdc>>;
struct Board {
    string id, name, role;
    fs::path storage, factory;
    Json manifest;
    int budget = 0;
    Strings serial, can;
    Channels cdc;
    uint32_t linked = 0;
    uint64_t uptimeUs = 0, txBytes = 0, rxBytes = 0;
    uint32_t txCount = 0, rxCount = 0;
    double txHz = 0, rxHz = 0;
    bool offline = true, custom = false;
    Json telemetry(double ratio, bool running, int gdbPort, bool gdbListening = false, bool gdbAttached = false) const;
    Board(const Options &opts, const fs::path &root, const Json &binding);
};
class Wire {
    Board &board;
    FileLock lease;
    std::unique_ptr<Child> child;
    Socket socket{io()};
    int selector;
    Bytes buffer = Bytes(8192);
    size_t offset = 0, filled = 0;
    Packet output;
    std::array<uint64_t,1024> stamps{};
    View read(size_t count);
    Cursor packet();
public:
    struct Send { uint8_t index; Frame frame; };
    std::vector<Send> outbound, forwarded;
    std::vector<std::pair<uint8_t, const Serial *>> uart;
    Wire(Board &board, const Options &opts, Log &log);
    ~Wire();
    void dispatch(uint64_t tick, const Imu &sample);
    void receiveCan(Frames &frames);
    void receiveState(uint64_t timeUs, Uarts &serial, uint64_t sampleNs);
    int select(uint8_t action);
    bool linked() const { return board.linked != 0; }
    void recordTx(size_t count) { board.txCount += uint32_t(count); }
    int pid() const { return child->pid(); }
    void cancel() { interrupt(socket); }
};
class Qemu {
    struct Port { Wire *wire; uint8_t index; string endpoint; };
    std::vector<std::unique_ptr<Wire>> wires;
    std::map<string, Port> uart;
    std::map<string, std::vector<Port>> routes;
    Frames pending;
public:
    explicit Qemu(std::vector<Board> &boards, const Json &ecu, const Options &opts, Log &log);
    void begin(uint64_t tick, const std::vector<Imu> &samples, const Uarts &serial, const Frames &commands, Frames &arrivals);
    void end(uint64_t timeUs, Uarts &received, uint64_t sampleNs);
    void cancel() { for (auto &w : wires) w->cancel(); }
    Wire &at(size_t index) { return *wires.at(index); }
};
} // namespace sm
