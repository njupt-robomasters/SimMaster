#include "lidar.hpp"

namespace sm {
namespace {
constexpr Vec defaultMid360ImuOffset{0.011, 0.02329, -0.04412};
Vec parseImuOffset(const Json &item) {
    if (!item.contains("imuOffsetM") || item.at("imuOffsetM").is_null()) return defaultMid360ImuOffset;
    auto offset = vectorOf(item.at("imuOffsetM"));
    for (double v : offset) require(std::isfinite(v), "Invalid imuOffsetM");
    return offset;
}
}
Scanner::Scanner(const World &world)
    : Scanner(world,field(world.robot.at("mounts"),"lidars",Json::array())) {}
Scanner::Scanner(const World &world, Json bindings)
    : model(mj_copyModel(nullptr,world.model.get()),mj_deleteModel), data(mj_makeData(model.get()),mj_deleteData),
      mounts(std::move(bindings)) {
    auto m = model.get();
    for (auto &item : mounts) sensors.push_back({Mount(m,item), parseImuOffset(item)});
    for (int i=0; i<m->ngeom; ++i) {
        // Exclude the host vehicle. All field and moving prop groups remain visible.
        if (m->geom_contype[i] == 2 && m->geom_conaffinity[i] == 5) m->geom_rgba[4*i+3] = 0;
        if (m->body_mocapid[m->geom_bodyid[i]]>=0) proxies.push_back(i);
    }
    for (auto &slot : queue) {
        slot.state.resize(mj_stateSize(m,mask));
        slot.dimensions.resize(proxies.size()*2);
    }
}
void Scanner::sample(const World &world, uint64_t tick, uint64_t stamp) {
    if (tick%5 || !enabled.load(std::memory_order_relaxed)) return;
    auto write = head.load(std::memory_order_relaxed);
    if (write-tail.load(std::memory_order_acquire) >= queue.size()) return;
    auto &slot = queue[write%queue.size()];
    slot.stamp = stamp;
    slot.raySlice = tick%10==0;
    slot.sweep = tick%100==0;
    mj_getState(world.model.get(),world.data.get(),slot.state.data(),mask);
    if (slot.sweep) for (size_t i=0; i<proxies.size(); ++i)
        std::copy_n(world.model->geom_size+3*proxies[i],2,slot.dimensions.data()+i*2);
    head.store(write+1,std::memory_order_release);
}
void Scanner::rays(const Sensor &sensor, Scan &scan) {
    // Four 96-point packets per 10 ms rolling slice (3,840 pts per 100 ms sweep = 38.4k pts/s).
    constexpr size_t count = 384;
    std::array<Vec,count> local, directions, normals;
    std::array<double,count> distances;
    std::array<int,count> ids;
    Vec origin;
    Quat rotation;
    sensor.mount.pose(data.get(),origin,rotation);
    for (size_t i=0; i<count; ++i) {
        double phase = tau*i/count, azimuth = phase + slice*.37;
        double elev = rad*(22.5+29.5*std::sin(7*phase+slice*.53));
        local[i] = {std::cos(elev)*std::cos(azimuth),std::cos(elev)*std::sin(azimuth),std::sin(elev)};
        mju_rotVecQuat(directions[i].data(),local[i].data(),rotation.data());
    }
    mj_multiRay(model.get(),data.get(),origin.data(),directions.front().data(),nullptr,1,-1,ids.data(),
                distances.data(),normals.front().data(),int(count),45);
    scan.points.resize(count);
    for (size_t i=0; i<count; ++i) {
        auto &p = scan.points[i];
        p = {};
        if (ids[i]<0 || distances[i]<.15 || distances[i]>45) continue;
        mju_scl3(p.position.data(),local[i].data(),distances[i]);
        double incidence = std::abs(mju_dot3(normals[i].data(),directions[i].data()));
        const auto color = model->geom_rgba+4*ids[i];
        const double reflectivity = std::clamp(.3*color[0]+.6*color[1]+.1*color[2],.02,1.);
        p.intensity = uint8_t(std::clamp(std::round(150*reflectivity*std::sqrt(incidence)),1.,150.));
        p.tag = incidence < .2 ? 1 : 0;
    }
}
bool Scanner::read(std::vector<Scan> &scans) {
    auto read = tail.load(std::memory_order_relaxed);
    auto write = head.load(std::memory_order_acquire);
    if (read == write) return false;
    auto &slot = queue[read%queue.size()];
    bool staleRays = false;
    if (slot.raySlice && write - read > 1) {
        for (unsigned next = read + 1; next != write; ++next) {
            if (queue[next%queue.size()].raySlice) { staleRays = true; break; }
        }
    }
    auto m = model.get();
    auto d = data.get();
    mj_setState(m,d,slot.state.data(),mask);
    if (slot.sweep) {
        pendingSweep = true;
        for (size_t i=0; i<proxies.size(); ++i) {
            auto g = proxies[i];
            double radius = slot.dimensions[i*2], height = slot.dimensions[i*2+1];
            m->geom_size[3*g] = m->geom_aabb[6*g+3] = m->geom_aabb[6*g+4] = radius;
            m->geom_size[3*g+1] = m->geom_aabb[6*g+5] = height;
            m->geom_rbound[g] = std::hypot(radius,height);
        }
    }
    const bool castRays = slot.raySlice && !staleRays;
    const bool endOfSweep = castRays && pendingSweep;
    if (castRays) {
        ++slice;
        pendingSweep = false;
    }
    // mj_multiRay reads geom_xpos/geom_xmat/geom_rbound and static mesh BVH; skip full collision/constraint/CRB.
    mj_kinematics(m,d);
    mj_comPos(m,d);
    mj_comVel(m,d);
    scans.resize(sensors.size());
    for (size_t i=0; i<sensors.size(); ++i) {
        auto &sensor = sensors[i];
        auto &scan = scans[i];
        scan.sensor = unsigned(i);
        scan.stamp = slot.stamp;
        scan.endOfSweep = endOfSweep;
        scan.points.clear();
        if (castRays) rays(sensor,scan);
        Vec origin, imuArmWorld, linear, acceleration{};
        Quat rotation, inverse;
        sensor.mount.pose(d,origin,rotation);
        mju_negQuat(inverse.data(),rotation.data());
        mju_rotVecQuat(imuArmWorld.data(),sensor.imuOffset.data(),rotation.data());
        double velocity[6];
        mj_objectVelocity(m,d,mjOBJ_XBODY,sensor.mount.body,velocity,0);
        Vec arm;
        mju_sub3(arm.data(),origin.data(),d->xpos+sensor.mount.body*3);
        mju_addTo3(arm.data(),imuArmWorld.data());
        mju_cross(linear.data(),velocity,arm.data());
        mju_addTo3(linear.data(),velocity+3);
        if (sensor.last && slot.stamp-sensor.last < 50000000)
            for (int k=0; k<3; ++k) acceleration[k] = (linear[k]-sensor.velocity[k])*200;
        acceleration[2] += 9.81;
        sensor.velocity = linear;
        sensor.last = slot.stamp;
        scan.motion.resize(1);
        auto &motion = scan.motion.front();
        motion.stamp = slot.stamp;
        mju_rotVecQuat(motion.sample.gyro.data(),velocity,inverse.data());
        mju_rotVecQuat(motion.sample.force.data(),acceleration.data(),inverse.data());
    }
    tail.store(read+1,std::memory_order_release);
    return true;
}
} // namespace sm
