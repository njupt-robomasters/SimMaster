#include "wire.hpp"
#include "core/assets.hpp"

namespace sm {
void Cdc::setWakeup(std::function<void()> callback) {
    std::lock_guard guard(mutex);
    wakeup = std::move(callback);
}
void Cdc::connect(bool active) {
    std::function<void()> notify;
    {
        std::lock_guard guard(mutex);
        if (connected == active) return;
        connected = active;
        ++generation;
        queued = 0;
        fromBoard.clear();
        toBoard.clear();
        notify = wakeup;
    }
    if (notify) notify();
}
bool Cdc::write(View data) {
    std::lock_guard guard(mutex);
    if (!connected || data.size() > maxBytes - toBoard.size()) return false;
    toBoard.insert(toBoard.end(), data.begin(), data.end());
    return true;
}
std::optional<Cdc::Chunk> Cdc::read(size_t maxLength) {
    std::lock_guard guard(mutex);
    if (fromBoard.empty()) return {};
    auto &front = fromBoard.front();
    auto count = std::min(maxLength, front.data.size());
    queued -= count;
    delivered += count;
    if (count == front.data.size()) {
        auto chunk = std::move(front);
        fromBoard.pop_front();
        return chunk;
    }
    Chunk chunk{{front.data.begin(), front.data.begin() + count}, front.sampleNs, false};
    front.data.erase(front.data.begin(), front.data.begin() + count);
    return chunk;
}
void Cdc::request(Packet &packet) {
    std::lock_guard guard(mutex);
    packet.put<uint8_t>(connected);
    packet.put<uint8_t>(generation != sent);
    sent = generation;
    inFlight = 0;
    if (!connected) return;
    packet.put<uint8_t>(fromBoard.size() < 2048 && queued <= maxBytes - 65535);
    inFlight = std::min<size_t>(1024, toBoard.size());
    packet.put<uint16_t>(uint16_t(inFlight));
    packet.bytes.insert(packet.bytes.end(), toBoard.begin(), toBoard.begin() + inFlight);
}
void Cdc::reply(Cursor &input, uint64_t tick, std::span<const uint64_t> stamps) {
    auto consumed = input.get<uint16_t>(), length = input.get<uint16_t>();
    auto timestamp = length ? input.get<uint64_t>() : 0;
    auto payload = input.take(length);
    if (consumed > inFlight) throw std::runtime_error("Invalid CDC reply");
    std::function<void()> notify;
    {
        std::lock_guard guard(mutex);
        if (generation != sent || !connected) return;
        const bool wasBackpressured = toBoard.size() > maxBytes - 16384;
        accepted += consumed;
        toBoard.erase(toBoard.begin(), toBoard.begin() + consumed);
        if (length) {
            // The virtual USB endpoint may have waited for host capacity for many
            // quanta. Charge that queueing time to the original simulation tick.
            auto origin = std::min(tick,timestamp/1000000);
            auto sample = tick-origin < stamps.size() ? stamps[origin%stamps.size()] : 0;
            fromBoard.push_back({Bytes(payload.begin(), payload.end()),sample,true});
            queued += length;
        }
        if (length || (consumed && wasBackpressured)) notify = wakeup;
    }
    if (notify) notify();
}
Board::Board(const Options &opts, const fs::path &root, const Json &binding) {
    id = field(binding, "boardId");
    name = field(binding, "displayNameKey", id);
    role = field(binding, "type");
    require(identifier(id) && identifier(utf8(root.filename())), "Invalid board or robot identifier");
    storage = opts.data / "robots" / root.filename() / "boards" / id;
    factory = factoryFirmware(root, binding);
    manifest = boardProfile(binding);
    manifest["frequency"] = binding.at("clockMHz").get<int>() * 1000000;
    budget = field(binding, "mips", manifest.at("defaultMips").get<int>());
    require(budget > 0 && budget <= 10000, "Invalid MCU instruction budget");
    std::map<string, bool> overrides;
    if (binding.contains("peripherals")) for (auto &[key, value] : binding.at("peripherals").items())
        require(overrides.emplace(lower(key), value.at("enabled").get<bool>()).second, "Duplicate peripheral");
    auto timerList = field(binding, "highFreqTimerWhitelist", field(manifest, "highFreqTimerWhitelist", Strings{}));
    std::set<string> timers;
    for (auto &name : timerList) require(timers.insert(lower(name)).second, "Duplicate timer");
    bool nvic = false, otg = false;
    for (auto &device : manifest.at("peripherals")) {
        const auto name = lower(field(device, "name")), kind = field(device, "kind");
        auto it = overrides.find(name);
        if (it != overrides.end()) {
            device["enabled"] = it->second;
            overrides.erase(it);
        }
        if (!field(device, "enabled", true)) continue;
        if (kind == "timer" && timers.erase(name)) device["highFreq"] = true;
        if (kind == "nvic") nvic = true;
        if (kind == "otg") otg = true;
        if (kind == "uart") serial.push_back(name);
        if (kind == "can" || kind == "fdcan") can.push_back(name);
    }
    require(nvic && timers.empty() && overrides.empty(), "Invalid peripheral configuration");
    manifest["highFreqTimerWhitelist"] = timerList;
    for (auto &[port, value] : binding.at("serialBindings").items()) {
        if (!port.starts_with("CDC")) continue;
        int index = std::stoi(port.substr(3));
        require(index > 0 && index <= manifest.at("cdcCount").get<int>() && port == "CDC" + to_string(index), "Unknown CDC endpoint");
        if (otg) cdc.push_back(std::make_shared<Cdc>(id, uint8_t(index)));
    }
    custom = fs::is_regular_file(storage / "firmware.elf");
}
Json Board::telemetry(double ratio, bool running, int gdbPort, bool gdbListening, bool gdbAttached) const {
    return {{"boardId", id}, {"boardName", name}, {"role", role}, {"firmwarePath", utf8(custom ? storage / "firmware.elf" : factory)},
        {"running", running && !offline}, {"simSpeedRatio", ratio}, {"mips", budget}, {"gdbPort", gdbPort},
        {"gdbEnabled", gdbPort != 0}, {"gdbListening", gdbListening}, {"gdbAttached", gdbAttached},
        {"gdbConnected", gdbListening}, {"canTxRateHz", txHz}, {"canRxRateHz", rxHz},
        {"uartTxBytes", txBytes}, {"uartRxBytes", rxBytes}, {"uptimeUs", uptimeUs}, {"userFirmware", custom}};
}
Wire::Wire(Board &board, const Options &opts, Log &log) : board(board), lease(board.storage / ".lock") {
    Listener listener(io());
    listen(listener);
    auto machine = "simmaster-stm32,port=" + to_string(listener.local_endpoint().port()) + ",mips=" + to_string(board.budget);
    if (board.linked) machine += ",can-sync=" + to_string(board.linked);
    auto spec = opts.cache / "boards" / board.storage.parent_path().parent_path().filename() / (board.id + ".json");
    atomicWrite(spec, board.manifest.dump());
    Strings args{"-M", machine, "-nographic", "-monitor", "none", "-serial", "none", "-nodefaults", "-icount", "shift=3,sleep=off"};
    child = std::make_unique<Child>(opts.qemu / exe("qemu-system-arm"), args, Child::Env{{"SIMMASTER_BOARD", utf8(spec)}},
        [&log, id = board.id](const string &s) { log.write("MCU", id + ": " + s); });
    socket = acceptUntil(listener, Clock::now() + 8s, [&] { return child->running(); });
    timeouts(socket, 5000);
    output.put<uint8_t>(1);
    output.text(board.id);
    output.text(field(board.manifest, "platform"));
    output.text(utf8(board.storage));
    output.text(utf8(board.factory));
    output.put<uint8_t>(uint8_t(board.serial.size()));
    for (auto &name : board.serial) output.text(name);
    output.put<uint8_t>(uint8_t(board.cdc.size()));
    for (auto &c : board.cdc) output.put(c->endpoint);
    output.put<uint8_t>(uint8_t(board.can.size()));
    for (auto &name : board.can) {
        output.text(name);
        output.put<uint8_t>(uint8_t(&name - board.can.data()));
    }
    send(socket, output.bytes);
    Cursor reply{read(16)};
    selector = reply.get<int32_t>();
    require(selector > 0 && selector <= 65535 && reply.get<unsigned>() == 7 && reply.get<unsigned>() == 1000 &&
            reply.get<int32_t>() == board.budget, "Incompatible Wire v7 handshake");
}
Wire::~Wire() { cancel(); }
View Wire::read(size_t count) {
    if (filled - offset < count) {
        if (offset + count > buffer.size()) {
            std::memmove(buffer.data(), buffer.data() + offset, filled - offset);
            filled -= offset;
            offset = 0;
            if (count > buffer.size()) buffer.resize(count);
        }
        while (filled - offset < count) filled += socket.read_some(asio::buffer(buffer.data() + filled, buffer.size() - filled));
    }
    offset += count;
    return View(buffer.data() + offset - count, count);
}
Cursor Wire::packet() {
    auto length = load<uint32_t>(read(4).data());
    if (length < 2 || length > (1 << 20)) throw std::runtime_error("Invalid Wire v7 reply size");
    return {read(length)};
}
void Wire::dispatch(uint64_t tick, const Imu &sample) {
    output.bytes.clear();
    output.put(tick);
    auto vector = [&](const Vec &v, double scale) {
        for (double x : v) output.put<int16_t>(int16_t(std::clamp(std::nearbyint(x / scale), -32768., 32767.)));
    };
    vector(sample.force, .00179443359375);
    vector(sample.gyro, .0010652644360316953);
    output.put<uint16_t>(uint16_t(uart.size()));
    for (auto &[index, data] : uart) {
        output.put(index);
        output.put<uint16_t>(uint16_t(data->bytes.size()));
        output.append(data->bytes);
        board.rxBytes += data->bytes.size();
    }
    for (auto &c : board.cdc) c->request(output);
    output.put<uint16_t>(uint16_t(outbound.size() + forwarded.size()));
    for (auto packets : {&outbound, &forwarded}) for (const auto &[wire, frame] : *packets) {
        output.put(wire);
        output.put(packets == &outbound ? std::max(frame.timeUs, tick * 1000) : frame.timeUs);
        output.put(frame.id);
        output.put<uint8_t>(frame.extended);
        output.put(frame.size);
        output.append(View(frame.data.data(), frame.size));
        ++board.rxCount;
    }
    send(socket, output.bytes);
    outbound.clear(); forwarded.clear(); uart.clear();
}
void Wire::receiveCan(Frames &frames) {
    auto in = packet();
    auto count = in.get<uint16_t>();
    for (unsigned i = 0; i < count; ++i) {
        auto &f = frames.emplace_back();
        f.bus = lower(board.id + "." + board.can.at(in.get<uint8_t>()));
        f.timeUs = in.get<uint64_t>();
        f.id = in.get<uint32_t>();
        f.extended = in.get<uint8_t>() != 0;
        f.size = in.get<uint8_t>();
        if (f.size > 8) throw std::runtime_error("Invalid CAN frame");
        auto bytes = in.take(f.size);
        std::copy(bytes.begin(), bytes.end(), f.data.begin());
    }
    in.finish();
}
void Wire::receiveState(uint64_t timeUs, Uarts &serial, uint64_t sampleNs) {
    auto in = packet();
    if (in.get<uint64_t>() != timeUs) throw std::runtime_error("QEMU and MuJoCo clocks diverged");
    in.take(16); // retired instructions and PC
    board.offline = bool(in.get<uint8_t>());
    in.take(4); // CAN overflows
    board.custom = bool(in.get<uint8_t>());
    board.uptimeUs += 1000;
    if (timeUs % 250000 == 0) {
        board.txHz = 4 * std::exchange(board.txCount, 0u);
        board.rxHz = 4 * std::exchange(board.rxCount, 0u);
    }
    auto bursts = in.get<uint32_t>();
    for (unsigned i = 0; i < bursts; ++i) {
        auto port = board.serial.at(in.get<uint8_t>());
        auto ns = in.get<uint64_t>();
        auto payload = in.take(in.get<uint16_t>());
        serial.push_back({lower(board.id + "." + port), Bytes(payload.begin(), payload.end()), ns});
        board.txBytes += payload.size();
    }
    if (!board.cdc.empty()) {
        if (in.get<uint8_t>()) {
            Json descriptor = {{"vid", in.get<uint16_t>()}, {"pid", in.get<uint16_t>()}, {"vendor", in.text()},
                               {"product", in.text()}, {"serial", in.text()}};
            for (auto &c : board.cdc) { std::lock_guard lock(c->mutex); c->descriptor = descriptor; }
        }
        auto tick = timeUs/1000-1;
        stamps[tick%stamps.size()] = sampleNs;
        for (auto &c : board.cdc) c->reply(in,tick,stamps);
    }
    in.finish();
}
int Wire::select(uint8_t action) {
    Socket control = connectTo(selector);
    timeouts(control, 5000);
    send(control, &action, 1);
    int32_t result;
    receive(control, &result, sizeof(result));
    if (result < 0) {
        string reason;
        try {
            unsigned length = 0;
            for (int shift = 0; shift <= 21; shift += 7) {
                uint8_t ch = 0;
                receive(control, &ch, 1);
                length |= unsigned(ch & 127) << shift;
                if (ch < 128) {
                    if (length <= 4096) {
                        reason.resize(length);
                        if (length) receive(control, reason.data(), length);
                    }
                    break;
                }
            }
        } catch (...) {}
        throw std::runtime_error(reason.empty() ? "Board rejected SWD operation" : "Board rejected SWD operation: " + reason);
    }
    if (action >= 128 && action != 255) board.uptimeUs = 0;
    return result;
}
} // namespace sm
