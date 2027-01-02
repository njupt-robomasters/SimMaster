#pragma once
#include "mcu/wire.hpp"
#include <mujoco/mujoco.h>
#include <random>
#include <numbers>

namespace sm {
using Model = std::unique_ptr<mjModel, decltype(&mj_deleteModel)>;
using Data = std::unique_ptr<mjData, decltype(&mj_deleteData)>;
using Quat = std::array<double, 4>; // MuJoCo internal wxyz
constexpr double pi = std::numbers::pi, tau = pi*2, rad = pi/180;
Json vectorJson(const double *v);
inline Vec vectorOf(const Json &v) {
    if (v.is_array()) return v.get<Vec>();
    return {v.at("x"), v.at("y"), v.at("z")};
}
Model buildModel(const fs::path &arena, const fs::path &robot, const fs::path &cache);
void loadMujoco(const fs::path &root);
struct Mount {
    int body;
    Vec offset;
    Quat rotation;
    Mount(const mjModel *model, const Json &binding);
    void pose(const mjData *data, Vec &point, Quat &attitude) const;
};
struct BoardSensor {
    Mount mount;
    Vec bias, velocity{}, filtered{};
    double calibration;
    bool first = true;
    std::mt19937 random{88};
    BoardSensor(const mjModel *model, const Json &binding);
    void reset() { velocity = {}; filtered = {}; first = true; }
    Imu sample(const mjModel *model, const mjData *data);
};
class World {
    struct Joint { int position, speed, actuator; };
    struct Prop { int position, speed; double value; };
    struct Proxy { int mocap, geom; };
    std::vector<Joint> joints;
    std::vector<Prop> props;
    std::vector<Proxy> proxies;
    std::vector<int> tires;
    std::vector<double> safe;
    std::vector<BoardSensor> sensors;
    int rootBody, qpos, dof;
    double minBoundX, maxBoundX, minBoundY, maxBoundY;
    bool infiniteArena = false;
    Vec sight;
    bool owned(int geom) const;
    void separate();
    void checkStep();
    void updateSight();
public:
    const string arena;
    const int robotId;
    const Json robot;
    const Strings names;
    Model model;
    Data data;
    Mount muzzle;
    std::optional<Mount> camera;
    std::vector<double> angle, speed, torque;
    std::vector<Imu> samples;
    double stepMs = 0, yaw = 0, pitch = 0;
    int activeRemote = 0, trips = 0;
    bool grounded = false;
    World(const fs::path &assets, const fs::path &cache, const string &arena, const string &profile, int robot,
          const Json &ecu, const Json &spawn);
    void reset(const Json &spawn, bool upright = false);
    void syncProps(const Json &values);
    void syncRemote(const Json &values);
    void friction(double value);
    void sample();
    void step(uint64_t endUs);
    Json pose(bool includeJoints) const;
    int propCount() const { return int(props.size()); }
    size_t jointIndex(const string &name) const;
    double jointPosition(size_t index) const { return data->qpos[joints[index].position]; }
    const double *position() const { return data->qpos + qpos; }
    const double *velocity() const { return data->qvel + dof; }
    std::pair<Vec, Vec> barrel() const;
};
} // namespace sm
