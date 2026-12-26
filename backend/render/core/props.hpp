#pragma once
#include "json.hpp"
#include <array>
#include <random>
#include <string>
#include <utility>

struct EnergyLights {
    std::array<int, 5> blades{}, order{0, 1, 2, 3, 4};
    bool custom = false, waiting = false, large = false;
    int center = 0;
    int preset = 0, stage = 0, mask = 0, progress = 0, completed = 0;
    int action = 0;
    double elapsed = 0;
    void select(int state);
    void advance(double dt);
};

struct Tower {
    int preset = 0, hp = 10000;
};

struct Base : Tower {
    double opening = 0, offsetMm = 0;
    int direction = 0;
    bool expert = true;
};

struct Station {
    double door = 0.0;
    int preset = 0, direction = 0;
    bool status = true;
};

struct Outpost : Tower {
    explicit Outpost(int side = 0) : color(side) { hp = 1000; }
    double angle = 0, normalizedSpeed = 1;
    double phaseError = 0, runTime = 5, clockError = 0;
    bool synchronized = false;
    void setSpin(int spin) {
        if (!spin || reverse != (spin == 1)) phaseError = 0;
        runTime = 5;
        clockError = 0;
        spinning = spin != 0;
        reverse = spin == 1;
        normalizedSpeed = spinning ? (reverse ? -1. : 1.) : 0.;
        preset = -1;
    }
    bool spinning = true, reverse = false;
    int color;
};

struct Core {
    Core(int side = 0) : team(side) {}
    enum Track { Shoulder, Elbow, Wrist, Lift, Pitch, Roll, Count };
    std::array<double, Count> value{};
    std::array<int, 3> mode{}, color{0, 1, 1};
    std::array<double, 6> pose{-200, 200, 800, 0, 90, 0};
    static constexpr double lower[] = {-200, 100, 500, -90, 0, -45};
    static constexpr double upper[] = {0, 300, 800, 90, 90, 45};
    void setPose(int index, double amount);
    double turn = 0, spin = 0, residual = 0;
    void solve();
    unsigned manual = 0;
    bool manualPose = false;
    int preset = 0, level = 0, stage = 0, target = 45;
    bool partner = false;
    double pauseAt = 0;
    int team;
    double elapsed = 0, transfer = 0;
    std::array<double, 6> goal = pose, destination{};
    static int tick(double angle);
    void advance(double dt);
    void edit(int track, double amount);
};

struct PropState {
    std::mt19937 random{std::random_device{}()};
    bool panel = false;
    int tab = 0, team = 0;
    int energySpec = 0, difficulty = 0;
    double time = 0;
    bool energyRunning = true, energyBig = false, reverse = false;
    double angle = 0, energyTime = 0;
    // Complete frontend snapshots own all mechanical motion, even between identical frames.
    bool authoritative = false;
    bool authoritativeRune = false;
    double runeAmplitude = 0, runeFrequency = 0;
    double phaseError = 0, timeError = 0;
    std::array<EnergyLights, 2> energy;
    std::array<Base, 2> base;
    std::array<Station, 2> station;
    std::array<Outpost, 2> outpost{Outpost(0), Outpost(1)};
    std::array<Core, 2> core{Core(0), Core(1)};

    bool canStep() const;
    bool inStepMode() const;
    std::pair<int, int> stepProgress() const;
    void interact(bool automatic);
    void nextStep();
    void resumeAuto();
    void advance(double seconds);
    void configure(const std::string &spec);
    void reset();
    void matchReset(); // Match start reset: resets all props AND closes dart station doors (door = 0).
    void resetObject(int object);
    void assemble(int level);
    bool locked() const;
    bool isAnimating() const;
    void play(int preset);

    // Reserved projectile hit HP deduction interface for base & outpost.
    int applyDamage(const std::string &kind, int side, int damage);

    // Full bidirectional JSON serialization for JSON-RPC synchronization with SimMaster.
    render::json::Value toJson() const;
    void applyJson(const render::json::Value &params);
};
