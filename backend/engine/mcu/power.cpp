#include "drive.hpp"

namespace sm {
void Tuning::update(const Json &settings) {
    voltage = std::clamp(field(settings, "supplyVoltage", voltage), 18., 26.);
    resistance = std::clamp(field(settings, "batteryResistanceMilliOhm", resistance), 0., 100.);
    friction = std::clamp(field(settings, "wheelFriction", friction), .01, 3.);
    spread = std::clamp(field(settings, "muzzleSpeedRangeMps", spread), 0., 5.);
    dispersion = std::clamp(field(settings, "ballisticDispersionDistM", dispersion), 0., 20.);
    unlimited = field(settings, "chassisUnlimitedPower", unlimited);
    capacitor = field(settings, "superCapEnabled", capacitor);
}
struct PowerBus::Capacitor {
    struct Signal { string name; int offset; double scale; };
    std::vector<Signal> signals;
    string bus;
    uint32_t command, feedback;
    bool big, extended, enabled = false;
    int enableByte, powerByte, mask, length, feedbackLength, timeoutMs, period, age = 0;
    double wattsPerCount, full, capacitance, resistance, maxAmps, efficiency, charge;
    double input = 0, output = 0, voltage = 0, current = 0, target = 0, buffer = 60;
    Capacitor(const Json &binding, const Json &spec) {
        bus = lower(field(binding,"boardId") + "." + field(binding,"canBus"));
        command = spec.at("commandId"); feedback = spec.at("feedbackId");
        full = spec.at("fullVoltageV"); capacitance = spec.at("capacitanceF"); resistance = spec.at("resistanceOhm");
        maxAmps = spec.at("maxCurrentA"); efficiency = spec.at("efficiency");
        require(full > 0 && capacitance > 0 && resistance >= 0 && maxAmps > 0 && efficiency > 0 && efficiency <= 1,
                "Invalid capacitor parameters");
        charge = full*capacitance;
        auto &p = spec.at("protocol");
        extended = field(p, "extended", false);
        big = p.at("byteOrder") == "big";
        enableByte = p.at("enableByte"); mask = p.at("enableMask"); powerByte = p.at("powerByte");
        length = field(p, "commandLength", 8); feedbackLength = field(p, "feedbackLength", 8);
        wattsPerCount = p.at("wattsPerCount"); timeoutMs = p.at("timeoutMs"); period = p.at("feedbackPeriodMs");
        require((big || p.at("byteOrder") == "little") && length >= 3 && length <= 8 && feedbackLength >= 2 && feedbackLength <= 8 &&
            enableByte >= 0 && enableByte < length && powerByte >= 0 && powerByte < length-1 &&
            (enableByte < powerByte || enableByte > powerByte+1) && mask > 0 && mask <= 255 &&
            period > 0 && timeoutMs > 0 && wattsPerCount > 0, "Invalid capacitor protocol");
        int used = 0;
        for (auto &field : p.at("feedback")) {
            int index = field.at("offset");
            require(index >= 0 && index < feedbackLength-1 && !(used & (3 << index)), "Overlapping capacitor signal");
            used |= 3 << index;
            signals.push_back({field.at("signal"), index, field.at("countsPerUnit")});
            signal(signals.back().name);
        }
        require(!signals.empty(), "Missing capacitor feedback");
    }
    bool converting() const { return enabled && age <= timeoutMs; }
    double energy() const { return charge*charge*.5/capacitance; }
    double capacity() const { return capacitance*full*full*.5; }
    double terminal() const { return charge/capacitance + current*resistance; }
    double signal(const string &name) const {
        if (name == "busVoltage") return voltage;
        if (name == "inputCurrent") return input;
        if (name == "outputCurrent") return output;
        if (name == "terminalVoltage") return terminal();
        if (name == "openCircuitVoltage") return charge/capacitance;
        if (name == "current") return current;
        if (name == "energy") return energy();
        if (name == "buffer") return buffer;
        if (name == "targetPower") return converting() ? target : 0;
        throw std::invalid_argument("Unknown capacitor signal");
    }
    Frame frame(uint64_t timeUs) const {
        Frame f{bus, timeUs, feedback, extended, uint8_t(feedbackLength)};
        for (auto &item : signals) {
            auto value = signed16(signal(item.name)*item.scale);
            if (big) be16(f.data.data()+item.offset, value);
            else store(f.data.data()+item.offset, value);
        }
        return f;
    }
    // A preview participates in the voltage solve. Only the final point integrates charge.
    double exchange(double load, double busVoltage, double limit, bool commit) {
        const bool active = enabled && age < timeoutMs;
        const double v = charge/capacitance;
        double watts = load, amps = 0;
        if (active) {
            const double net = std::max(0., target) - load;
            const double actual = net >= 0 ? net*efficiency : net/efficiency;
            const double root = std::sqrt(std::max(0., v*v + 4*resistance*actual));
            const double minimum = resistance > 0 ? -v/(2*resistance) : -maxAmps;
            amps = std::clamp(2*actual/std::max(.001, v+root), -maxAmps, maxAmps);
            amps = std::clamp(amps, std::max(minimum, -charge*1000), (full*capacitance-charge)*1000);
            double power = amps*(v+amps*resistance);
            watts = std::max(0., load + (power >= 0 ? power/efficiency : power*efficiency));
        }
        if (commit) {
            voltage = busVoltage;
            output = load/voltage; input = watts/voltage; current = amps;
            if (age <= timeoutMs) ++age;
            if (active) {
                charge += amps*.001;
                double boost = maxAmps*v*std::clamp((v-10)*.5, 0., 1.);
                buffer = std::clamp(buffer+(std::min(target,limit)+boost-load)*.001, 0., 60.);
            }
        }
        return watts;
    }
};
PowerBus::PowerBus(const Json &ecu, const Json &library) {
    if (ecu.contains("superCap") && ecu.at("superCap").is_object()) {
        auto &binding = ecu.at("superCap");
        cap = std::make_unique<Capacitor>(binding, library.at(field(binding,"model")));
    }
}
PowerBus::~PowerBus() = default;
void PowerBus::reset() {
    buffer = 60;
    cut = excess = 0;
    intervals = 0;
    if (cap) { cap->charge = cap->full*cap->capacitance; cap->current = 0; cap->buffer = 60; }
}
void PowerBus::prepare(const Tuning &settings, Supply &ports, uint64_t timeUs, Frames &out) {
    if (settings.unlimited) reset();
    if (ports.dead) {
        // Death restores referee energy, not the physical supercapacitor charge.
        buffer = 60;
        cut = excess = 0;
        intervals = 0;
    }
    ports.chassis &= cut <= 0;
    connected = cap && settings.capacitor && ports.chassis;
    if (!cap) return;
    if (!connected) {
        cap->enabled = false;
        cap->target = cap->voltage = cap->input = cap->output = cap->current = 0;
        cap->buffer = buffer;
    } else if ((timeUs/1000) % cap->period == 0) out.push_back(cap->frame(timeUs));
}
void PowerBus::receive(const Frame &frame) {
    if (!connected || frame.bus != cap->bus || frame.id != cap->command || frame.extended != cap->extended ||
        frame.size != cap->length) return;
    cap->enabled = frame.data[cap->enableByte] & cap->mask;
    auto d = frame.data.data()+cap->powerByte;
    cap->target = cap->wattsPerCount*(cap->big ? int16_t(d[0] << 8 | d[1]) : load<int16_t>(d));
    cap->age = 0;
}
void PowerBus::solve(const Tuning &settings, const Supply &ports, std::vector<Motor> &motors) {
    supply = settings.voltage;
    limit = std::max(1., ports.limit);
    double r = settings.resistance*.001;
    auto demand = [&](double v, bool commit, bool &constant) {
        double drive = 0, other = 0;
        for (auto &motor : motors) {
            auto &load = motor.supply == "chassis" ? drive : other;
            load += motor.power(v, commit, constant);
        }
        if (connected) drive = cap->exchange(drive, v, limit, commit);
        if (commit) watts = drive;
        return drive + other;
    };
    double high = supply, low = supply*.5, load = 0;
    bool constant = false;
    while (r > 0 && high-low > 1e-7) {
        double trial = (high+low)*.5;
        bool atTarget = true;
        if (!constant) load = demand(trial, false, atTarget);
        if (r*load > trial*(supply-trial)) high = trial;
        else { low = trial; constant = atTarget; }
    }
    voltage = high;
    amps = demand(voltage, true, constant)/voltage;
    if (settings.unlimited) { reset(); return; }
    if (ports.dead) return;
    cut = ports.trip && cut > .001+1e-9 ? cut-.001 : 0;
    // RMUC and RMUL settle net work once per 100 ms, including exact exhaustion.
    excess += (watts-limit)*.001;
    if (++intervals == 100) {
        buffer = std::clamp(buffer-excess, 0., 60.);
        if (ports.trip && buffer <= 1e-9 && excess > 0 && cut <= 0) cut = 5;
        intervals = 0; excess = 0;
    }
}
void PowerBus::describe(Json &out, const Tuning &settings, const Supply &ports) const {
    double joules = cap ? cap->energy() : 0, capacity = cap ? cap->capacity() : 0;
    out["energy"] = {{"powerW", watts}, {"bufferJ", buffer}, {"capacitorJ", settings.unlimited ? 2000 : joules},
        {"capacityJ", settings.unlimited ? 2000 : capacity}, {"thrustScale", ports.chassis ? 1 : 0}, {"cutSeconds", cut},
        {"capacitorEnabled", settings.capacitor}, {"limitEnabled", !settings.unlimited}, {"limitW", limit}};
    out["battery"] = {{"openCircuitV", supply}, {"resistanceMilliOhm", settings.resistance}, {"voltageV", voltage},
        {"currentA", amps}, {"dropV", supply-voltage}, {"powerW", voltage*amps}};
    out["capacitor"] = {{"connected", connected}, {"converterEnabled", connected && cap->converting()},
        {"busVoltageV", cap ? cap->voltage : 0}, {"busCurrentA", cap ? cap->input : 0}, {"outputCurrentA", cap ? cap->output : 0},
        {"terminalV", cap ? cap->terminal() : 0}, {"openCircuitV", cap ? cap->charge/cap->capacitance : 0},
        {"currentA", cap ? cap->current : 0}, {"energyJ", joules}, {"capacityJ", capacity},
        {"virtualBufferJ", cap ? cap->buffer : buffer}, {"targetPowerW", connected && cap->converting() ? cap->target : 0}};
}
} // namespace sm
