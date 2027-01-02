#pragma once
#include "physics/world.hpp"
#include "driver.hpp"

namespace sm {
struct Supply {
    bool chassis = true, gimbal = true, shooter = true, trip = false, coast = false, dead = false;
    double limit = 60;
    bool unlimited() const { return limit >= 65535; }
};
struct Tuning {
    double voltage = 25.2, resistance = 40, friction = .9, spread = 0, dispersion = 0;
    void update(const Json &settings);
};
int16_t signed16(double raw);
struct Motor {
    struct FeedbackChannel {
        int periodUs;
        uint64_t nextUs;
        int tag;
    };
    Driver driver;
    string name, board, canBus, bus, supply;
    int direction;
    bool replyOnCommand = false;
    std::vector<FeedbackChannel> channels;
    Frames pendingReplies;
    double offset, reduction, ratio, maxTorque, maxCurrent, resistance, torqueConstant;
    double inertia, viscosity, backEmf;
    double angle = 0, speed = 0, torque = 0, target = 0, commandHz = 0, feedbackHz = 0;
    int age = 101, commands = 0, feedbacks = 0;
    bool powered = true;
    Motor(const fs::path &root, const Json &binding);
    double encoderAngle() const { return offset + angle*ratio; }
    double encoderSpeed() const { return speed*ratio; }
    void sample(double position, double velocity, const Supply &ports);
    void receive(const Frame &frame, double voltage = 25.2);
    void resolve();
    double power(double voltage, bool commit, bool &atTarget);
    void advanceRotor(double voltage);
    void advance(uint64_t us, Frames &out, double voltage = 25.2);
    Json telemetry() const;
};
class PowerBus {
    struct Capacitor;
    std::unique_ptr<Capacitor> cap;
    double excess = 0, supply = 0, amps = 0, watts = 0;
    unsigned intervals = 0;
    bool connected = false;
public:
    double buffer = 60, cut = 0, voltage = 25.2, limit = 60;
    PowerBus(const fs::path &root, const Json &ecu);
    ~PowerBus();
    void reset();
    void prepare(Supply &ports, uint64_t timeUs, Frames &out);
    void receive(const Frame &frame);
    void solve(const Tuning &settings, const Supply &ports, std::vector<Motor> &motors);
    void describe(Json &output, const Tuning &settings, const Supply &ports) const;
};
class Drive {
    struct Transmission {
        Driver driver;
        std::vector<size_t> joints, inputs;
        std::vector<double> angles, rows;
        void sample(const World &world, std::vector<Motor> &motors, const Supply &ports);
        void apply(World &world, const std::vector<Motor> &motors) const;
    };
    std::vector<Transmission> transmissions;
    std::vector<std::pair<size_t, size_t>> direct;
    std::vector<size_t> rotors;
    std::vector<Motor> motors;
    PowerBus power;
    size_t left = 0, right = 0, feeder = 0;
    double radius = 0, shotsPerRev = 0, elapsed = 0, pending = 0, lastFire = -1e12;
    std::mt19937 random{std::random_device{}()};
    std::normal_distribution<double> noise;
    Json shot(const World &world);
public:
    Tuning tuning;
    Supply ports;
    double speed = 0, rate = 0, lastSpeed = 0;
    uint64_t shots = 0;
    double buffer() const { return power.buffer; }
    Drive(const fs::path &root, const Json &ecu, World &world);
    void resetEnergy() { power.reset(); }
    void prepare(World &world, Supply supply, uint64_t timeUs, Frames &commands);
    void apply(World &world, const Frames &arrivals);
    void fire(const World &world, Json &events);
    void telemetry(Json &payload) const;
};
} // namespace sm
