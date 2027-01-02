#include "wire.hpp"

namespace sm {
Qemu::Qemu(std::vector<Board> &boards, const Json &ecu, const Options &opts, Log &log) {
    std::map<string, std::pair<size_t, uint8_t>> ports;
    for (size_t i = 0; i < boards.size(); ++i) {
        auto &b = boards[i];
        for (uint8_t index = 0; index < b.can.size(); ++index)
            ports.emplace(lower(b.id + "." + b.can[index]), std::pair{i, index});
    }
    for (auto &link : ecu.at("canLinks")) for (auto &endpoint : link) {
        auto [board, index] = ports.at(lower(endpoint.get<string>()));
        auto &mask = boards.at(board).linked;
        require((mask & (1u << index)) == 0, "Repeated CAN endpoint");
        mask |= 1u << index;
    }
    for (auto &board : boards) {
        auto &w = wires.emplace_back(std::make_unique<Wire>(board, opts, log));
        for (uint8_t i = 0; i < board.serial.size(); ++i) uart[lower(board.id + "." + board.serial[i])] = {w.get(), i, {}};
    }
    for (auto &[name, location] : ports) {
        auto [board, index] = location;
        routes[name] = {{wires[board].get(), index, name}};
    }
    for (auto &link : ecu.at("canLinks")) for (auto &source : link) for (auto &target : link) {
        if (source == target) continue;
        auto &from = routes.at(lower(source.get<string>()));
        from.push_back(routes.at(lower(target.get<string>())).front());
    }
}
void Qemu::begin(uint64_t tick, const std::vector<Imu> &samples, const Uarts &serial, const Frames &commands, Frames &arrivals) {
    for (auto &s : serial) {
        const auto &port = uart.at(s.endpoint);
        port.wire->uart.emplace_back(port.index, &s);
    }
    for (auto &frame : commands) for (auto &port : routes.at(frame.bus))
        port.wire->outbound.push_back({port.index, frame});
    // All CPUs must enter the same quantum before the first blocking receive.
    for (size_t i = 0; i < wires.size(); ++i) wires[i]->dispatch(tick, samples[i]);
    arrivals.clear();
    for (auto &wire : wires) {
        auto start = arrivals.size();
        wire->receiveCan(arrivals);
        wire->recordTx(arrivals.size() - start);
    }
    // Every attached driver observes the entire bus, including feedback and linked boards.
    arrivals.insert(arrivals.end(), commands.begin(), commands.end());
    const size_t originals = arrivals.size();
    for (size_t i = 0; i < originals; ++i) {
        const auto &linked = routes.at(arrivals[i].bus);
        for (size_t j = 1; j < linked.size(); ++j) {
            auto copy = arrivals[i];
            copy.bus = linked[j].endpoint;
            arrivals.push_back(std::move(copy));
        }
    }
    std::stable_sort(arrivals.begin(), arrivals.end(), [](auto &a, auto &b) {
        return std::tie(a.timeUs, a.id, a.bus) < std::tie(b.timeUs, b.id, b.bus);
    });
}
void Qemu::end(uint64_t timeUs, Uarts &received, uint64_t sampleNs) {
    received.clear();
    pending.clear();
    for (auto &wire : wires) {
        wire->receiveState(timeUs, received, sampleNs);
        if (wire->linked()) wire->receiveCan(pending);
    }
    for (auto &frame : pending) {
        auto &wire = routes.at(frame.bus);
        for (size_t i = 1; i < wire.size(); ++i) wire[i].wire->forwarded.push_back({wire[i].index, frame});
    }
}
} // namespace sm
