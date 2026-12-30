#include "drive.hpp"

namespace sm {
namespace {
double decode(uint64_t bits, double range, int levels = 65535) { return range * (2.*bits / levels - 1); }
uint16_t encode(double value, double range, int levels = 65535) {
    return uint16_t(std::nearbyint((std::clamp(value/range, -1., 1.)+1) * levels * .5));
}
}
int16_t signed16(double raw) { return int16_t(std::clamp(std::nearbyint(raw), -32768., 32767.)); }
void be16(uint8_t *data, int value) { data[0] = uint8_t(value >> 8); data[1] = uint8_t(value); }
Motor::Motor(const Json &binding, const Json &spec) {
    static const std::map<string, Mode> protocols{{"DJI_CURRENT", Mode::Dji}, {"DM_MIT", Mode::Dm},
        {"RMD", Mode::Rmd}, {"VESC", Mode::Vesc}, {"EL05", Mode::El05}};
    mode = protocols.at(field(spec, "protocol"));
    enabled = mode != Mode::Dm && mode != Mode::El05;
    name = field(binding,"name"); board = field(binding,"boardId"); canBus = field(binding,"canBus");
    bus = lower(board + "." + canBus);
    supply = field(binding, "powerPort");
    require(supply == "chassis" || supply == "gimbal" || supply == "shooter", "Unknown motor supply");
    commandId = binding.at("commandId"); feedbackId = binding.at("feedbackId");
    direction = field(binding, "invertDir", false) ? -1 : 1;
    offset = field(binding, "zeroOffsetRad", 0.);
    reduction = field(binding, "reduction", 1.);
    ratio = direction*reduction;
    maxTorque = field(binding, "maxTorqueNm", spec.at("maxTorqueNm").get<double>());
    maxCurrent = field(binding, "maxCurrentA", spec.at("maxCurrentA").get<double>());
    resistance = spec.at("resistanceOhm");
    feedbackPeriod = field(binding, "feedbackPeriodUs", 1000);
    nextFeedback = field(binding, "feedbackPhaseUs", 0u);
    angleRange = field(spec, "angleRange", pi); speedRange = field(spec, "speedRange", 0.);
    torqueRange = field(spec, "torqueRange", 0.); rawCurrent = field(spec, "rawCurrent", 0.);
    inertia = field(spec, "inertia", .002); viscosity = field(spec, "viscosity", .008);
    require(feedbackPeriod > 0 && maxTorque > 0 && maxCurrent > 0 && inertia > 0 && resistance >= 0 &&
            reduction > 0 && (mode != Mode::Dji || rawCurrent > 0) &&
            (enabled || (angleRange > 0 && torqueRange > 0 && speedRange > 0)), "Invalid motor " + name);
    torqueConstant = maxTorque / maxCurrent;
    if (spec.contains("voltage") && !spec.at("voltage").is_null()) {
        auto &v = spec.at("voltage");
        for (auto &cmd : v.at("commandIds")) if (cmd == commandId) {
            voltageScale = v.at("fullScale"); backEmf = v.at("backEmfPerRadS");
            require(mode == Mode::Dji && voltageScale > 0 && backEmf >= 0, "Invalid voltage layout");
        }
    }
}
void Motor::sample(double position, double velocity, const Supply &ports) {
    if (age <= 100) ++age;
    powered = supply == "chassis" ? ports.chassis : supply == "gimbal" ? ports.gimbal : ports.shooter;
    if (!powered) {
        age = 101;
        enabled = mode != Mode::Dm && mode != Mode::El05;
        torque = 0;
    }
    angle = position; speed = velocity;
}
void Motor::receive(const Frame &frame) {
    if (!powered || frame.bus != bus || frame.extended != (mode == Mode::Vesc || mode == Mode::El05) ||
        (frame.extended ? frame.id & 255 : frame.id) != commandId ||
        (frame.size != 8 && !(mode == Mode::Vesc && frame.size == 4))) return;
    const auto *d = frame.data.data();
    switch (mode) {
    case Mode::Dji: {
        auto index = ((feedbackId - 0x201) % 4) * 2;
        auto raw = int16_t(d[index] << 8 | d[index+1]);
        requested = maxTorque*(voltageScale ? raw/voltageScale - encoderSpeed()*backEmf : raw/rawCurrent);
        break;
    }
    case Mode::Dm: {
        if (d[7] >= 0xfb && d[7] <= 0xfd && std::all_of(d, d+7, [](uint8_t b){ return b == 255; })) {
            enabled = d[7] == 0xfc;
            requested = kp = kd = 0;
            break;
        }
        uint64_t word = 0;
        for (auto byte : frame.data) word = (word << 8) | byte;
        goal = decode(word >> 48, angleRange);
        goalSpeed = decode(word >> 36 & 4095, speedRange, 4095);
        kp = (word >> 24 & 4095)*500./4095;
        kd = (word >> 12 & 4095)*5./4095;
        requested = decode(word & 4095, torqueRange, 4095);
        break;
    }
    case Mode::Rmd:
        if (d[0] != 0x94 && d[0] != 0xa1) return;
        rmd = d[0];
        if (rmd == 0xa1) requested = load<int16_t>(d+4)*.01*torqueConstant;
        break;
    case Mode::Vesc: {
        int32_t value = int32_t(uint32_t(d[0]) << 24 | d[1] << 16 | d[2] << 8 | d[3]);
        if ((frame.id >> 8) == 3) speedTarget = value*tau/60;
        else if ((frame.id >> 8) == 1) { speedTarget.reset(); requested = value*.001*torqueConstant; }
        else return;
        break;
    }
    case Mode::El05: {
        unsigned type = frame.id >> 24;
        if (type == 1) requested = decode((frame.id >> 8) & 65535, torqueRange);
        else if ((type == 3 || type == 4) && (frame.id >> 8 & 255) == feedbackId) {
            enabled = type == 3; requested = 0;
        } else return;
        break;
    }
    }
    age = 0;
    ++commands;
}
void Motor::resolve() {
    if (!enabled || age > 100) { target = 0; return; }
    double effort = speedTarget ? .006*(*speedTarget - encoderSpeed())/reduction :
        requested + kp*(goal - std::remainder(encoderAngle(), tau)) + kd*(goalSpeed - encoderSpeed());
    target = direction*std::clamp(effort, -maxTorque, maxTorque);
}
double Motor::power(double voltage, bool commit, bool &atTarget) {
    double maximum = maxTorque * std::clamp(voltage/25.2, 0., 1.);
    double demand = std::clamp(target, -maximum, maximum);
    if (demand*speed > 0) {
        double headroom = std::max(0., voltage - std::abs(speed)*torqueConstant);
        double available = torqueConstant*headroom/std::max(1e-6, resistance);
        demand = std::clamp(demand, -available, available);
    }
    if (commit) torque = demand;
    atTarget &= demand == target;
    double amps = demand/torqueConstant;
    return powered ? std::max(0., demand*speed) + amps*amps*resistance + 1 : 0;
}
void Motor::advanceRotor(double voltage) {
    double ceiling = std::max(std::abs(speed), voltage/torqueConstant);
    speed = std::clamp(speed + (torque-viscosity*speed)*.001/inertia, -ceiling, ceiling);
    angle += speed*.001;
}
void Motor::advance(uint64_t us, Frames &out) {
    while (nextFeedback < us) {
        if (powered) { out.push_back(feedback()); ++feedbacks; }
        nextFeedback += feedbackPeriod;
    }
    if (us % 250000 != 0) return;
    commandHz = 4 * std::exchange(commands, 0);
    feedbackHz = 4 * std::exchange(feedbacks, 0);
}
Frame Motor::feedback() const {
    Frame frame{bus, nextFeedback, feedbackId, mode == Mode::Vesc || mode == Mode::El05};
    auto d = frame.data.data();
    double position = encoderAngle(), velocity = encoderSpeed(), amps = torque/torqueConstant*direction;
    double positive = position - std::floor(position/tau)*tau;
    switch (mode) {
    case Mode::Dji:
        be16(d, int(std::floor(positive/tau*8192)) & 8191);
        be16(d+2, signed16(velocity*60/tau));
        be16(d+4, signed16(amps/maxCurrent*rawCurrent));
        d[6] = 30;
        break;
    case Mode::Dm: {
        d[0] = uint8_t((enabled ? 16 : 0) | (commandId & 15));
        be16(d+1, encode(std::remainder(position,tau), angleRange));
        auto v = encode(velocity, speedRange, 4095), t = encode(torque*direction, torqueRange, 4095);
        d[3] = uint8_t(v >> 4); d[4] = uint8_t((v << 4) | (t >> 8)); d[5] = uint8_t(t);
        d[6] = d[7] = 30;
        break;
    }
    case Mode::Rmd:
        d[0] = rmd;
        if (rmd == 0x94) store(d+6, uint16_t(int(std::floor(positive*36000/tau)) % 36000));
        else { d[1] = 30; store(d+2, signed16(amps*100)); store(d+4, signed16(velocity*360/tau)); }
        break;
    case Mode::Vesc: {
        frame.id |= 9 << 8;
        int32_t rpm = int32_t(std::nearbyint(velocity*60/tau));
        be16(d, rpm >> 16); be16(d+2, rpm);
        be16(d+4, signed16(amps*10)); be16(d+6, signed16(1000*amps/maxCurrent));
        break;
    }
    case Mode::El05:
        frame.id |= 2u << 24 | (enabled ? 2u << 22 : 0) | commandId << 8;
        be16(d, encode(std::remainder(position,4*tau), angleRange));
        be16(d+2, encode(velocity, speedRange)); be16(d+4, encode(torque*direction, torqueRange));
        be16(d+6, 300);
        break;
    }
    return frame;
}
Json Motor::telemetry() const {
    return {{"name", name}, {"boardId", board}, {"canBus", canBus}, {"online", age <= 100}, {"powered", powered},
            {"angleRad", angle}, {"speedRadS", speed}, {"torqueNm", torque}, {"targetTorqueNm", target},
            {"commandHz", commandHz}, {"feedbackHz", feedbackHz}};
}
} // namespace sm
