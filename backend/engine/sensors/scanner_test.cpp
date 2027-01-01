#include "sensors/lidar.hpp"
#include <cmath>
#include <cstdlib>
#include <iostream>

using namespace sm;

namespace {
constexpr Vec kExpectedImuOffset{0.011, 0.02329, -0.04412};
constexpr double kGravity = 9.81;

void checkNear(double actual, double expected, double tol, const char *label) {
    if (!std::isfinite(actual) || std::abs(actual - expected) > tol) {
        std::cerr << "FAIL " << label << ": actual=" << actual << " expected=" << expected
                  << " diff=" << std::abs(actual - expected) << " tol=" << tol << '\n';
        std::exit(1);
    }
}

void checkVec(const Vec &actual, const Vec &expected, double tol, const char *label) {
    for (int i = 0; i < 3; ++i) {
        string name = string(label) + "[" + to_string(i) + "]";
        checkNear(actual[i], expected[i], tol, name.c_str());
    }
}

// Inject a synthetic body pose/velocity into World before Scanner::sample() so IMU kinematics are exact.
void setRootMotion(World &world, double yawRad, const Vec &omegaWorld) {
    int base = mj_name2id(world.model.get(), mjOBJ_JOINT, "r0_root_free");
    require(base >= 0, "Missing r0_root_free");
    int qp = world.model->jnt_qposadr[base];
    int qv = world.model->jnt_dofadr[base];
    mju_zero(world.data->qvel, world.model->nv);
    world.data->qpos[qp + 0] = 0.0;
    world.data->qpos[qp + 1] = 0.0;
    world.data->qpos[qp + 2] = 0.5;
    world.data->qpos[qp + 3] = std::cos(yawRad * 0.5);
    world.data->qpos[qp + 4] = 0.0;
    world.data->qpos[qp + 5] = 0.0;
    world.data->qpos[qp + 6] = std::sin(yawRad * 0.5);
    // For freejoint, qvel[3..5] is angular velocity in body frame; for pure Z rotation body==world.
    world.data->qvel[qv + 3] = omegaWorld[0];
    world.data->qvel[qv + 4] = omegaWorld[1];
    world.data->qvel[qv + 5] = omegaWorld[2];
    mj_kinematics(world.model.get(), world.data.get());
    mj_comPos(world.model.get(), world.data.get());
    mj_comVel(world.model.get(), world.data.get());
}

void setTunnelSentryNeutralJoints(World &world) {
    for (const char *name : {"r0_yaw1_joint", "r0_susp_fl_joint", "r0_susp_fr_joint", "r0_susp_rl_joint", "r0_susp_rr_joint"}) {
        int j = mj_name2id(world.model.get(), mjOBJ_JOINT, name);
        require(j >= 0, string("Missing joint ") + name);
        world.data->qpos[world.model->jnt_qposadr[j]] = 0.0;
    }
    mj_kinematics(world.model.get(), world.data.get());
    mj_comPos(world.model.get(), world.data.get());
    mj_comVel(world.model.get(), world.data.get());
}

Scan readMotion(Scanner &scanner, const World &world, uint64_t tick, uint64_t stampNs) {
    std::vector<Scan> scans;
    scanner.sample(world, tick, stampNs);
    require(scanner.read(scans) && !scans.empty() && !scans[0].motion.empty(), "Expected IMU sample");
    return scans[0];
}
} // namespace

int main(int argc, char **argv) {
    try {
        const auto args = arguments(argc, argv);
        require(args.size() >= 2, "Usage: lidar_imu_test <assetsDir> <cacheDir> [runtimeRoot]");
        const fs::path assets = pathOf(args[0]);
        const fs::path cache = pathOf(args[1]);
        fs::create_directories(cache);
        loadMujoco(args.size() >= 3 ? pathOf(args[2]) : executableDir());

        // 1. Verify tunnel_sentry manifest alignment and stationary gravity vector under Rz(180)*Rx(-15).
        const auto sentryEcu = readJson(assets / "robots" / "tunnel_sentry" / "ecu.json");
        World sentry(assets, cache, "lab_flat", "tunnel_sentry", 7, sentryEcu, Json::object());
        const auto &sentryLidar = sentry.robot.at("mounts").at("lidars").at(0);
        checkVec(vectorOf(sentryLidar.at("localPose").at("xyz")), {0.0558, -0.1636, 0.1136}, 1e-9, "tunnel_sentry.xyz");
        checkVec(vectorOf(sentryLidar.at("localPose").at("rpyDeg")), {-15.0, 0.0, 180.0}, 1e-9, "tunnel_sentry.rpyDeg");
        checkVec(vectorOf(sentryLidar.at("imuOffsetM")), kExpectedImuOffset, 1e-9, "tunnel_sentry.imuOffsetM");

        Scanner sentryScanner(sentry);
        sentryScanner.enabled = true;
        setTunnelSentryNeutralJoints(sentry);
        setRootMotion(sentry, 0.0, {0, 0, 0});
        const double s15 = std::sin(15.0 * rad), c15 = std::cos(15.0 * rad);
        const Vec expectedGravityLidar{0.0, -kGravity * s15, kGravity * c15};
        (void)readMotion(sentryScanner, sentry, 5, 1'000'000'000ULL);
        auto staticScan = readMotion(sentryScanner, sentry, 10, 1'005'000'000ULL);
        checkVec(staticScan.motion[0].sample.force, expectedGravityLidar, 1e-4, "tunnel_sentry.staticGravity");
        checkVec(staticScan.motion[0].sample.gyro, {0, 0, 0}, 1e-6, "tunnel_sentry.staticGyro");

        // 2. Verify rotation lever-arm centripetal & tangential acceleration from imuOffsetM.
        // Compare against a zero-offset clone to isolate the exact contribution of R * imuOffsetM.
        World sentryZero(assets, cache, "lab_flat", "tunnel_sentry", 7, sentryEcu, Json::object());
        const_cast<Json &>(sentryZero.robot)["mounts"]["lidars"][0]["imuOffsetM"] = {0.0, 0.0, 0.0};
        Scanner zeroScanner(sentryZero);
        zeroScanner.enabled = true;
        setTunnelSentryNeutralJoints(sentryZero);

        const double omegaZ = 10.0;
        const double dt = 0.005;
        const Vec omega{0.0, 0.0, omegaZ};
        const Quat qMount = [&] {
            Vec angles{-15.0 * rad, 0.0, 180.0 * rad};
            Quat q;
            mju_euler2Quat(q.data(), angles.data(), "XYZ");
            return q;
        }();
        auto worldArm = [&](double yaw) {
            Quat qYaw{std::cos(yaw * 0.5), 0.0, 0.0, std::sin(yaw * 0.5)};
            Quat qTotal;
            mju_mulQuat(qTotal.data(), qYaw.data(), qMount.data());
            Vec out;
            mju_rotVecQuat(out.data(), kExpectedImuOffset.data(), qTotal.data());
            return out;
        };
        auto invQuat = [&](double yaw) {
            Quat qYaw{std::cos(yaw * 0.5), 0.0, 0.0, std::sin(yaw * 0.5)};
            Quat qTotal, inv;
            mju_mulQuat(qTotal.data(), qYaw.data(), qMount.data());
            mju_negQuat(inv.data(), qTotal.data());
            return inv;
        };

        // 2a. Constant yaw rate (centripetal term)
        Scanner spinScanner(sentry);
        spinScanner.enabled = true;
        Scanner spinZero(sentryZero);
        spinZero.enabled = true;
        setRootMotion(sentry, 0.0, omega);
        setRootMotion(sentryZero, 0.0, omega);
        (void)readMotion(spinScanner, sentry, 5, 2'000'000'000ULL);
        (void)readMotion(spinZero, sentryZero, 5, 2'000'000'000ULL);

        const double yaw1 = omegaZ * dt;
        setRootMotion(sentry, yaw1, omega);
        setRootMotion(sentryZero, yaw1, omega);
        auto spinWithOffset = readMotion(spinScanner, sentry, 10, 2'005'000'000ULL);
        auto spinNoOffset = readMotion(spinZero, sentryZero, 10, 2'005'000'000ULL);

        Vec v0, v1, aDiffWorld, aDiffLidar, expectedGyroLidar;
        Vec r0 = worldArm(0.0), r1 = worldArm(yaw1);
        mju_cross(v0.data(), omega.data(), r0.data());
        mju_cross(v1.data(), omega.data(), r1.data());
        for (int k = 0; k < 3; ++k) aDiffWorld[k] = (v1[k] - v0[k]) * 200.0;
        const Quat inv1 = invQuat(yaw1);
        mju_rotVecQuat(aDiffLidar.data(), aDiffWorld.data(), inv1.data());
        mju_rotVecQuat(expectedGyroLidar.data(), omega.data(), inv1.data());

        Vec actualDiff;
        mju_sub3(actualDiff.data(), spinWithOffset.motion[0].sample.force.data(), spinNoOffset.motion[0].sample.force.data());
        checkVec(actualDiff, aDiffLidar, 1e-4, "imuOffset.centripetalDiff");
        checkVec(spinWithOffset.motion[0].sample.gyro, expectedGyroLidar, 1e-5, "imuOffset.spinGyro");
        checkVec(spinNoOffset.motion[0].sample.gyro, expectedGyroLidar, 1e-5, "imuZero.spinGyro");

        // 2b. Pure angular acceleration from rest (tangential term alpha x (R * imuOffsetM))
        const double alphaZ = 50.0;
        const Vec omegaStep{0.0, 0.0, alphaZ * dt};
        Scanner alphaScanner(sentry);
        alphaScanner.enabled = true;
        Scanner alphaZero(sentryZero);
        alphaZero.enabled = true;
        setRootMotion(sentry, 0.0, {0, 0, 0});
        setRootMotion(sentryZero, 0.0, {0, 0, 0});
        (void)readMotion(alphaScanner, sentry, 5, 3'000'000'000ULL);
        (void)readMotion(alphaZero, sentryZero, 5, 3'000'000'000ULL);

        setRootMotion(sentry, 0.0, omegaStep);
        setRootMotion(sentryZero, 0.0, omegaStep);
        auto alphaWith = readMotion(alphaScanner, sentry, 10, 3'005'000'000ULL);
        auto alphaWithout = readMotion(alphaZero, sentryZero, 10, 3'005'000'000ULL);
        Vec alphaVec{0.0, 0.0, alphaZ}, tangWorld, tangLidar, actualTang;
        mju_cross(tangWorld.data(), alphaVec.data(), r0.data());
        mju_rotVecQuat(tangLidar.data(), tangWorld.data(), invQuat(0.0).data());
        mju_sub3(actualTang.data(), alphaWith.motion[0].sample.force.data(), alphaWithout.motion[0].sample.force.data());
        checkVec(actualTang, tangLidar, 1e-4, "imuOffset.tangentialDiff");

        // 3. Verify wheel_leg declares the same factory MID-360 IMU offset.
        const auto wlEcu = readJson(assets / "robots" / "wheel_leg" / "ecu.json");
        World wheelLeg(assets, cache, "lab_flat", "wheel_leg", 3, wlEcu, Json::object());
        checkVec(vectorOf(wheelLeg.robot.at("mounts").at("lidars").at(0).at("imuOffsetM")), kExpectedImuOffset, 1e-9,
                 "wheel_leg.imuOffsetM");

        std::cout << "OK  lidar_imu_test (gravity=" << staticScan.motion[0].sample.force[0] << ","
                  << staticScan.motion[0].sample.force[1] << "," << staticScan.motion[0].sample.force[2]
                  << " centripetalDiff=" << actualDiff[0] << "," << actualDiff[1] << "," << actualDiff[2]
                  << " tangentialDiff=" << actualTang[0] << "," << actualTang[1] << "," << actualTang[2] << ")\n";
        return 0;
    } catch (const std::exception &e) {
        std::cerr << "FAIL lidar_imu_test: " << e.what() << '\n';
        return 1;
    }
}
