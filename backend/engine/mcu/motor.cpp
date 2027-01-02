#include "drive.hpp"

namespace sm {
int16_t signed16(double raw) { return int16_t(std::clamp(std::nearbyint(raw), -32768., 32767.)); }
Motor::Motor(const fs::path &root, const Json &binding) : driver(root, binding) {
    const auto spec = driver.spec();
    name = field(binding,"name"); board = field(binding,"boardId"); canBus = field(binding,"canBus");
    bus = lower(board + "." + canBus);
    supply = field(binding, "powerPort");
    require(supply == "chassis" || supply == "gimbal" || supply == "shooter", "Unknown motor supply");
    direction = field(binding, "invertDir", false) ? -1 : 1;
    offset = field(binding, "zeroOffsetRad", 0.);
    reduction = field(binding, "reduction", 1.);
    ratio = direction*reduction;
    maxTorque = spec.at("maxTorqueNm");
    maxCurrent = spec.at("maxCurrentA");
    resistance = spec.at("resistanceOhm");
    const string feedbackMode = field(spec, "feedbackMode", string("periodic"));
    require(feedbackMode == "periodic" || feedbackMode == "reply", "Invalid motor feedbackMode " + name);
    replyOnCommand = feedbackMode == "reply";
    if (replyOnCommand) {
        require(!binding.contains("feedbackPeriodUs") && !binding.contains("feedbackPhaseUs"),
                "Reply-only motor does not support periodic feedback settings: " + name);
    } else if (spec.contains("feedbackChannels")) {
        require(!binding.contains("feedbackPeriodUs"),
                "Multi-channel motor configures rates in params: " + name);
        const auto &list = spec.at("feedbackChannels");
        require(list.is_array(), "Invalid feedbackChannels " + name);
        const uint64_t basePhase = field(binding, "feedbackPhaseUs", 0u);
        for (const auto &entry : list) {
            int periodUs = entry.at("periodUs").get<int>();
            uint64_t phaseUs = basePhase + field(entry, "phaseUs", 0u);
            int tag = field(entry, "tag", 0);
            require(periodUs > 0, "Invalid feedback channel period " + name);
            channels.push_back({periodUs, phaseUs, tag});
        }
    } else {
        int periodUs = binding.contains("feedbackPeriodUs")
            ? binding.at("feedbackPeriodUs").get<int>()
            : field(spec, "feedbackPeriodUs", 1000);
        require(periodUs > 0, "Invalid motor feedbackPeriodUs " + name);
        channels.push_back({periodUs, field(binding, "feedbackPhaseUs", 0u), 0});
    }
    inertia = field(spec, "inertia", .002);
    viscosity = field(spec, "viscosity", .008);
    require(maxTorque > 0 && maxCurrent > 0 && inertia > 0 && viscosity >= 0 &&
            resistance >= 0 && reduction > 0, "Invalid motor " + name);
    torqueConstant = maxTorque / maxCurrent;
    backEmf = field(spec, "backEmfPerRadS", torqueConstant);
    require(backEmf >= 0, "Invalid back EMF " + name);
}
void Motor::sample(double position, double velocity, const Supply &ports) {
    if (age <= 100) ++age;
    const bool power = supply == "chassis" ? ports.chassis : supply == "gimbal" ? ports.gimbal : ports.shooter;
    if (powered && !power) {
        age = 101;
        driver.reset();
        pendingReplies.clear();
        torque = 0;
    }
    powered = power;
    angle = position; speed = velocity;
}
void Motor::receive(const Frame &frame, double voltage) {
    if (!powered || frame.bus != bus || !driver.command(frame, encoderSpeed())) return;
    age = 0;
    ++commands;
    if (replyOnCommand && pendingReplies.size() < 32) {
        pendingReplies.push_back(driver.feedback(bus, frame.timeUs,
            {encoderAngle(), encoderSpeed(), torque*direction, torque*direction/torqueConstant, voltage, 0.}));
    }
}
void Motor::resolve() {
    if (!powered || age > 100) { target = 0; return; }
    double effort = driver.effort(encoderAngle(), encoderSpeed(), reduction);
    target = direction*std::clamp(effort, -maxTorque, maxTorque);
}
double Motor::power(double voltage, bool commit, bool &atTarget) {
    double maximum = maxTorque * std::clamp(voltage/25.2, 0., 1.);
    double demand = std::clamp(target, -maximum, maximum);
    if (demand*speed > 0) {
        double headroom = std::max(0., voltage - std::abs(speed)*backEmf);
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
void Motor::advance(uint64_t us, Frames &out, double voltage) {
    if (replyOnCommand) {
        if (powered) {
            for (auto &reply : pendingReplies) {
                out.push_back(std::move(reply));
                ++feedbacks;
            }
        }
        pendingReplies.clear();
    } else {
        for (auto &ch : channels) {
            while (ch.nextUs < us) {
                if (powered) {
                    out.push_back(driver.feedback(bus, ch.nextUs,
                        {encoderAngle(), encoderSpeed(), torque*direction, torque*direction/torqueConstant, voltage, double(ch.tag)}));
                    ++feedbacks;
                }
                ch.nextUs += ch.periodUs;
            }
        }
    }
    if (us % 250000 != 0) return;
    commandHz = 4 * std::exchange(commands, 0);
    feedbackHz = 4 * std::exchange(feedbacks, 0);
}
Json Motor::telemetry() const {
    return {{"name", name}, {"boardId", board}, {"canBus", canBus}, {"online", age <= 100}, {"powered", powered},
            {"angleRad", angle}, {"speedRadS", speed}, {"torqueNm", torque}, {"targetTorqueNm", target},
            {"commandHz", commandHz}, {"feedbackHz", feedbackHz}};
}
} // namespace sm
