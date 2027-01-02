#include "drive.hpp"

namespace sm {
Drive::Drive(const fs::path &root, const Json &ecu, World &world) : power(root, ecu) {
    std::map<string,size_t> indices, inputs;
    for (auto &b : ecu.at("actuators")) {
        auto index = motors.size();
        auto &motor = motors.emplace_back(root, b);
        require(!motor.name.empty() && indices.emplace(motor.name,index).second, "Invalid actuator name");
        auto joint = world.jointIndex(field(b, "joint"));
        if (!field(b, "transmission").empty()) {
            auto name = field(b, "transmission") + "." + field(b, "transmissionInput");
            require(inputs.emplace(name, index).second, "Repeated transmission input");
        } else if (joint < world.names.size()) direct.emplace_back(index,joint);
        else if (motor.supply == "shooter") rotors.push_back(index);
        else throw std::invalid_argument("Unknown motor joint");
    }
    if (ecu.contains("transmissions")) for (auto &b : ecu.at("transmissions")) {
        auto name = field(b, "name");
        auto &drive = transmissions.emplace_back(Transmission{Driver(root, b)});
        for (const auto &key : b.at("joints")) drive.joints.push_back(world.jointIndex(key.get<string>()));
        for (const auto &key : b.at("inputs")) drive.inputs.push_back(inputs.at(name + "." + key.get<string>()));
        drive.angles.resize(drive.joints.size());
        drive.rows.resize((drive.joints.size() + 1) * drive.inputs.size());
    }
    if (ecu.contains("launcher") && ecu.at("launcher").is_object()) {
        auto &b = ecu.at("launcher");
        left = indices.at(field(b,"left")); right = indices.at(field(b,"right")); feeder = indices.at(field(b,"feeder"));
        const auto &geometry = world.robot.at("launcher");
        radius = geometry.at("wheelRadiusM"); shotsPerRev = geometry.at("shotsPerRev");
        require(radius > 0 && shotsPerRev > 0, "Invalid launcher geometry");
    }
}
void Drive::Transmission::sample(const World &world, std::vector<Motor> &motors, const Supply &ports) {
    for (size_t i = 0; i < joints.size(); ++i) angles[i] = world.angle[joints[i]];
    // Each script row contains shaft angle followed by d(angle)/d(joint).
    driver.sample(angles, rows);
    size_t cursor = 0;
    for (auto motor : inputs) {
        double angle = rows[cursor++], speed = 0;
        for (auto joint : joints) speed += rows[cursor++]*world.speed[joint];
        motors[motor].sample(angle, speed, ports);
    }
}
void Drive::Transmission::apply(World &world, const std::vector<Motor> &motors) const {
    // Apply J^T to the same rows to preserve mechanical work.
    for (auto joint : joints) world.torque[joint] = 0;
    size_t cursor = 0;
    for (auto motor : inputs) {
        ++cursor;
        for (auto joint : joints) world.torque[joint] += rows[cursor++]*motors[motor].torque;
    }
}
void Drive::prepare(World &world, Supply supply, uint64_t timeUs, Frames &commands) {
    ports = supply;
    power.prepare(ports, timeUs, commands);
    for (auto [motor, joint] : direct) motors[motor].sample(world.angle[joint], world.speed[joint], ports);
    for (auto &drive : transmissions) drive.sample(world, motors, ports);
    for (auto i : rotors) motors[i].sample(motors[i].angle, motors[i].speed, ports);
    for (auto &motor : motors) motor.advance(timeUs+1000, commands, power.voltage);
}
void Drive::apply(World &world, const Frames &arrivals) {
    for (auto &packet : arrivals) {
        power.receive(packet);
        for (auto &motor : motors) motor.receive(packet, power.voltage);
    }
    for (auto &motor : motors) motor.resolve();
    power.solve(tuning, ports, motors);
    for (auto [motor, joint] : direct) world.torque[joint] = motors[motor].torque;
    for (auto &drive : transmissions) drive.apply(world, motors);
    for (auto i : rotors) motors[i].advanceRotor(power.voltage);
}
Json Drive::shot(const World &world) {
    auto [origin, forward] = world.barrel();
    double sample;
    do sample = noise(random); while (std::abs(sample) > 3);
    lastSpeed = speed + tuning.spread*sample/6;
    if (tuning.dispersion > 0) {
        double x, y, r;
        do { x = noise(random); y = noise(random); r = std::hypot(x,y); } while (r == 0 || r > 3);
        constexpr double armorHalfWidthM = .111 / 2;
        double angle = r * std::atan(armorHalfWidthM/tuning.dispersion)/3;
        Vec axis = std::abs(forward[2]) < .9999 ? Vec{0,0,1} : Vec{0,1,0};
        Vec side, up;
        mju_cross(side.data(), axis.data(), forward.data());
        mju_normalize3(side.data());
        mju_cross(up.data(), forward.data(), side.data());
        for (int i = 0; i < 3; ++i) forward[i] = forward[i]*std::cos(angle)+(side[i]*x+up[i]*y)*std::sin(angle)/r;
    }
    mju_scl3(forward.data(), forward.data(), lastSpeed);
    return {{"speedMps", lastSpeed}, {"origin", vectorJson(origin.data())}, {"velocity", vectorJson(forward.data())}};
}
void Drive::fire(const World &world, Json &events) {
    if (!radius) return;
    elapsed += .001;
    double l = std::abs(motors[left].speed), r = std::abs(motors[right].speed);
    speed = (l+r)*.5*radius;
    if (elapsed-lastFire > std::max(.5, 2/std::max(rate,1.))) rate = 0;
    if ((!ports.shooter && !ports.coast) || std::min(l,r)*radius < 1) { pending = 0; return; }
    // Never accumulate negative debt when firmware reverses the feeder to unjam,
    // and never throw inside the 1 kHz HIL loop on extreme transient speeds.
    pending = std::max(0., pending + motors[feeder].speed*.001*shotsPerRev/tau);
    if (pending < 1) return;
    const int count = std::min(int(pending), 16);
    pending = std::min(pending - count, 1.);
    rate = count/(elapsed-lastFire);
    lastFire = elapsed;
    shots += count;
    for (int i = 0; i < count; ++i) events.push_back(shot(world));
}
void Drive::telemetry(Json &out) const {
    out["motors"] = Json::array();
    for (auto &motor : motors) out["motors"].push_back(motor.telemetry());
    power.describe(out, tuning, ports);
    out["launcherSpeedMps"] = speed;
    out["launcherRateHz"] = rate;
    if (shots) out["lastShotSpeedMps"] = lastSpeed;
    out["shotCount"] = shots;
}
} // namespace sm
