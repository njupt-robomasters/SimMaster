#include "drive.hpp"

namespace sm {
namespace {
Json library(const Options &opts, const fs::path &root, const char *name) {
    Json contents = readJson(opts.root / "runtime" / "boards" / name);
    auto path = root / "local" / name;
    if (fs::is_regular_file(path)) {
        auto overrides = readJson(path);
        for (auto &[key, value] : overrides.items()) contents[key].update(value);
    }
    return contents;
}
}
Drive::Drive(const Options &opts, const fs::path &root, const Json &ecu, World &world)
    : power(ecu, library(opts, root, "supercaps.json")) {
    auto models = library(opts, root, "motors.json");
    std::map<string,size_t> indices, inputs;
    for (auto &b : ecu.at("actuators")) {
        auto index = motors.size();
        auto &motor = motors.emplace_back(b, models.at(field(b,"motorType")));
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
        auto &thigh = b.at("thigh"), &calf = b.at("calf");
        legs.push_back({world.jointIndex(field(b,"hip")), world.jointIndex(field(b,"knee")),
            inputs.at(name+".A"), inputs.at(name+".E"), b.at("mirror"), thigh.at(0), thigh.at(1),
            calf.at(0), calf.at(1), b.at("activeLinkM"), b.at("passiveLinkM")});
        require(legs.back().active > 0 && legs.back().passive > 0, "Invalid five-bar links");
    }
    if (ecu.contains("launcher") && ecu.at("launcher").is_object()) {
        auto &b = ecu.at("launcher");
        left = indices.at(field(b,"left")); right = indices.at(field(b,"right")); feeder = indices.at(field(b,"feeder"));
        const auto &geometry = world.robot.at("launcher");
        radius = geometry.at("wheelRadiusM"); shotsPerRev = geometry.at("shotsPerRev");
        require(radius > 0 && shotsPerRev > 0, "Invalid launcher geometry");
    }
}
void Drive::Leg::sample(const World &world, std::vector<Motor> &motors, const Supply &ports) {
    double c = std::cos(world.angle[knee]), s = std::sin(world.angle[knee]);
    double dx = c*calfX + s*calfZ, dz = -s*calfX + c*calfZ;
    double x = thighX + dx, z = thighZ + dz, length = std::max(1e-6, std::hypot(x,z));
    double center = pi*.5 + mirror*(world.angle[hip]+std::atan2(-x,-z));
    double dl = (x*dz-z*dx)/length, ds = (x*dx+z*dz)/(length*length);
    double diff = active*active-passive*passive;
    double spread = std::acos(std::clamp((length*length+diff)/(2*active*length), -.999999, .999999));
    double derivative = -(1-diff/(length*length))*dl/(2*active*std::sin(spread));
    kneeA = -mirror*ds-derivative;
    kneeE = -mirror*ds+derivative;
    motors[a].sample(pi-center-spread, -mirror*world.speed[hip]+kneeA*world.speed[knee], ports);
    motors[e].sample(spread-center, -mirror*world.speed[hip]+kneeE*world.speed[knee], ports);
}
void Drive::prepare(World &world, Supply supply, uint64_t timeUs, Frames &commands) {
    ports = supply;
    power.prepare(tuning, ports, timeUs, commands);
    for (auto [motor, joint] : direct) motors[motor].sample(world.angle[joint], world.speed[joint], ports);
    for (auto &leg : legs) leg.sample(world, motors, ports);
    for (auto i : rotors) motors[i].sample(motors[i].angle, motors[i].speed, ports);
    for (auto &motor : motors) motor.advance(timeUs+1000, commands);
}
void Drive::apply(World &world, const Frames &arrivals) {
    for (auto &packet : arrivals) {
        power.receive(packet);
        for (auto &motor : motors) motor.receive(packet);
    }
    for (auto &motor : motors) motor.resolve();
    power.solve(tuning, ports, motors);
    for (auto [motor, joint] : direct) world.torque[joint] = motors[motor].torque;
    // The transpose of the velocity Jacobian preserves work in each five-bar linkage.
    for (auto &leg : legs) {
        double a = motors[leg.a].torque, e = motors[leg.e].torque;
        world.torque[leg.hip] = -leg.mirror*(a+e);
        world.torque[leg.knee] = leg.kneeA*a + leg.kneeE*e;
    }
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
    pending += motors[feeder].speed*.001*shotsPerRev/tau;
    if (pending < 1) return;
    int count = int(pending);
    require(count <= 1024, "Invalid feeder travel");
    pending -= count;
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
