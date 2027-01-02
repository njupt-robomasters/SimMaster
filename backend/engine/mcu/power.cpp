#include "drive.hpp"

namespace sm {
void Tuning::update(const Json &settings) {
    voltage = std::clamp(field(settings, "supplyVoltage", voltage), 18., 26.);
    resistance = std::clamp(field(settings, "batteryResistanceMilliOhm", resistance), 0., 100.);
    friction = std::clamp(field(settings, "wheelFriction", friction), .01, 3.);
    spread = std::clamp(field(settings, "muzzleSpeedRangeMps", spread), 0., 5.);
    dispersion = std::clamp(field(settings, "ballisticDispersionDistM", dispersion), 0., 20.);
}
struct PowerBus::Capacitor {
    Driver driver;
    string bus;
    bool enabled = false;
    bool replyOnCommand = false;
    int timeoutMs, period = 0, age = 0;
    unsigned pendingReplies = 0;
    double full, capacitance, resistance, maxAmps, efficiency, charge;
    double input = 0, output = 0, voltage = 0, current = 0, target = 0, buffer = 60;
    Capacitor(const fs::path &root, const Json &binding) : driver(root, binding) {
        const auto spec = driver.spec();
        bus = lower(field(binding,"boardId") + "." + field(binding,"canBus"));
        full = spec.at("fullVoltageV"); capacitance = spec.at("capacitanceF"); resistance = spec.at("resistanceOhm");
        maxAmps = spec.at("maxCurrentA"); efficiency = spec.at("efficiency");
        timeoutMs = spec.at("timeoutMs");
        const string mode = field(spec, "feedbackMode", string("periodic"));
        require(mode == "periodic" || mode == "reply", "Invalid capacitor feedbackMode");
        replyOnCommand = mode == "reply";
        if (!replyOnCommand) period = spec.at("feedbackPeriodMs");
        require(full > 0 && capacitance > 0 && resistance >= 0 && maxAmps > 0 && efficiency > 0 && efficiency <= 1 &&
                (replyOnCommand || period > 0) && timeoutMs > 0, "Invalid capacitor parameters");
        charge = full*capacitance;
    }
    bool active() const { return enabled && age < timeoutMs; }
    bool converting() const { return active(); }
    double energy() const { return charge*charge*.5/capacitance; }
    double capacity() const { return capacitance*full*full*.5; }
    double terminal() const { return charge/capacitance + current*resistance; }
    Frame frame(uint64_t timeUs) {
        return driver.feedback(bus, timeUs, {voltage, output, terminal(), current, input, energy(), buffer,
                                              converting() ? target : 0, charge/capacitance});
    }
    // A preview participates in the voltage solve. Only the final point integrates charge.
    double exchange(double load, double busVoltage, double limit, bool commit) {
        const bool isActive = active();
        const double v = charge/capacitance;
        double watts = load, amps = 0;
        if (isActive) {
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
            if (isActive) {
                charge += amps*.001;
                double boost = maxAmps*v*std::clamp((v-10)*.5, 0., 1.);
                buffer = std::clamp(buffer+(std::min(target,limit)+boost-load)*.001, 0., 60.);
            }
        }
        return watts;
    }
};
PowerBus::PowerBus(const fs::path &root, const Json &ecu) {
    if (ecu.contains("superCap") && ecu.at("superCap").is_object())
        cap = std::make_unique<Capacitor>(root, ecu.at("superCap"));
}
PowerBus::~PowerBus() = default;
void PowerBus::reset() {
    buffer = 60;
    cut = excess = 0;
    intervals = 0;
    if (cap) { cap->charge = cap->full*cap->capacitance; cap->current = 0; cap->buffer = 60; cap->pendingReplies = 0; }
}
void PowerBus::prepare(Supply &ports, uint64_t timeUs, Frames &out) {
    ports.limit = std::clamp(ports.limit, 1., Supply::maxPowerLimitW);
    limit = ports.limit;
    if (ports.dead) {
        // Death restores referee energy, not the physical supercapacitor charge.
        buffer = 60;
        cut = excess = 0;
        intervals = 0;
    }
    ports.chassis &= cut <= 0;
    connected = cap && ports.chassis;
    if (!cap) return;
    if (!connected) {
        cap->enabled = false;
        cap->pendingReplies = 0;
        cap->target = cap->voltage = cap->input = cap->output = cap->current = 0;
        cap->buffer = buffer;
    } else if (cap->replyOnCommand) {
        while (cap->pendingReplies > 0) {
            out.push_back(cap->frame(timeUs));
            --cap->pendingReplies;
        }
    } else if ((timeUs/1000) % cap->period == 0) out.push_back(cap->frame(timeUs));
}
void PowerBus::receive(const Frame &frame) {
    if (!connected || frame.bus != cap->bus) return;
    auto result = cap->driver.converter(frame);
    if (!result) return;
    cap->enabled = result->first;
    cap->target = result->second;
    cap->age = 0;
    if (cap->replyOnCommand && cap->pendingReplies < 16) ++cap->pendingReplies;
}
void PowerBus::solve(const Tuning &settings, const Supply &ports, std::vector<Motor> &motors) {
    supply = settings.voltage;
    // 65535 W is the real numeric power cap (never unlimited or overpower-bypass).
    limit = std::clamp(ports.limit, 1., Supply::maxPowerLimitW);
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
    out["energy"] = {{"powerW", watts}, {"bufferJ", buffer}, {"capacitorJ", joules},
        {"capacityJ", capacity}, {"thrustScale", ports.chassis ? 1 : 0}, {"cutSeconds", cut},
        {"capacitorEnabled", bool(cap)}, {"limitEnabled", true}, {"limitW", limit}};
    out["battery"] = {{"openCircuitV", supply}, {"resistanceMilliOhm", settings.resistance}, {"voltageV", voltage},
        {"currentA", amps}, {"dropV", supply-voltage}, {"powerW", voltage*amps}};
    out["capacitor"] = {{"connected", connected}, {"converterEnabled", connected && cap->converting()},
        {"busVoltageV", cap ? cap->voltage : 0}, {"busCurrentA", cap ? cap->input : 0}, {"outputCurrentA", cap ? cap->output : 0},
        {"terminalV", cap ? cap->terminal() : 0}, {"openCircuitV", cap ? cap->charge/cap->capacitance : 0},
        {"currentA", cap ? cap->current : 0}, {"energyJ", joules}, {"capacityJ", capacity},
        {"virtualBufferJ", cap ? cap->buffer : buffer}, {"targetPowerW", connected && cap->converting() ? cap->target : 0}};
}
} // namespace sm
