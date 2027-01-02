#include "sensors/lidar.hpp"
#include <cmath>
#include <cstdlib>
#include <iostream>
#ifdef _WIN32
#include <windows.h>
#endif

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
void setRootMotion(World &world, double yawRad, const Vec &omegaWorld, const Vec &linearWorld = {0, 0, 0}) {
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
    world.data->qvel[qv + 0] = linearWorld[0];
    world.data->qvel[qv + 1] = linearWorld[1];
    world.data->qvel[qv + 2] = linearWorld[2];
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
    require(scanner.read(scans, stampNs, false, false) && !scans.empty() && !scans[0].motion.empty(),
            "Expected IMU sample");
    return scans[0];
}

void loadTestMujoco(const Strings &args) {
#ifdef _WIN32
    const auto exeDir = executableDir();
    std::vector<fs::path> candidates{
        exeDir / "mujoco.dll",
        exeDir.parent_path() / "engine" / "runtime" / "mujoco" / "mujoco.dll",
    };
    if (args.size() >= 3) {
        const fs::path root = pathOf(args[2]);
        candidates.push_back(root / "runtime" / "mujoco" / "mujoco.dll");
        candidates.push_back(root / "mujoco.dll");
    }
    bool loaded = false;
    for (const auto &dll : candidates) {
        std::error_code ec;
        if (!fs::is_regular_file(dll, ec)) continue;
        if (LoadLibraryExW(dll.c_str(), nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32)) {
            loaded = true;
            break;
        }
    }
    if (!loaded) throw std::runtime_error("Failed to load MuJoCo DLL from exeDir, staged engine runtime, or SDK");
    if (mj_version() != mjVERSION_HEADER) throw std::runtime_error("MuJoCo ABI version mismatch");
#else
    loadMujoco(args.size() >= 3 ? pathOf(args[2]) : executableDir());
#endif
}
} // namespace

int main(int argc, char **argv) {
    try {
        const auto args = arguments(argc, argv);
        require(args.size() >= 2, "Usage: lidar_imu_test <assetsDir> <cacheDir> [runtimeRoot]");
        const fs::path assets = pathOf(args[0]);
        const fs::path cache = pathOf(args[1]);
        fs::create_directories(cache);
        loadTestMujoco(args);

        // 1. Verify tunnel_sentry manifest alignment and stationary gravity vector under Rz(180)*Rx(-15).
        const Json noBoards{{"boards", Json::array()}};
        World sentry(assets, cache, "lab_flat", "tunnel_sentry", 7, noBoards, Json::object());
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
        auto zeroMounts = sentryScanner.mounts;
        zeroMounts.at(0)["imuOffsetM"] = {0.0, 0.0, 0.0};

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
        Scanner spinZero(sentry, zeroMounts);
        spinZero.enabled = true;
        setRootMotion(sentry, 0.0, omega);
        (void)readMotion(spinScanner, sentry, 5, 2'000'000'000ULL);
        (void)readMotion(spinZero, sentry, 5, 2'000'000'000ULL);

        const double yaw1 = omegaZ * dt;
        setRootMotion(sentry, yaw1, omega);
        auto spinWithOffset = readMotion(spinScanner, sentry, 10, 2'005'000'000ULL);
        auto spinNoOffset = readMotion(spinZero, sentry, 10, 2'005'000'000ULL);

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
        Scanner alphaZero(sentry, zeroMounts);
        alphaZero.enabled = true;
        setRootMotion(sentry, 0.0, {0, 0, 0});
        (void)readMotion(alphaScanner, sentry, 5, 3'000'000'000ULL);
        (void)readMotion(alphaZero, sentry, 5, 3'000'000'000ULL);

        setRootMotion(sentry, 0.0, omegaStep);
        auto alphaWith = readMotion(alphaScanner, sentry, 10, 3'005'000'000ULL);
        auto alphaWithout = readMotion(alphaZero, sentry, 10, 3'005'000'000ULL);
        Vec alphaVec{0.0, 0.0, alphaZ}, tangWorld, tangLidar, actualTang;
        mju_cross(tangWorld.data(), alphaVec.data(), r0.data());
        mju_rotVecQuat(tangLidar.data(), tangWorld.data(), invQuat(0.0).data());
        mju_sub3(actualTang.data(), alphaWith.motion[0].sample.force.data(), alphaWithout.motion[0].sample.force.data());
        checkVec(actualTang, tangLidar, 1e-4, "imuOffset.tangentialDiff");

        // 3. Verify wheel_leg declares the same factory MID-360 IMU offset.
        World wheelLeg(assets, cache, "lab_flat", "wheel_leg", 3, noBoards, Json::object());
        checkVec(vectorOf(wheelLeg.robot.at("mounts").at("lidars").at(0).at("imuOffsetM")), kExpectedImuOffset, 1e-9,
                 "wheel_leg.imuOffsetM");

        // 4. Verify zero-queue triple-buffer latest-state overwrite (100 samples -> 1 read yields latest).
        Scanner latestScanner(sentry);
        latestScanner.enabled = true;
        setTunnelSentryNeutralJoints(sentry);
        for (uint64_t t = 1; t <= 100; ++t) {
            setRootMotion(sentry, 0.0, {0.0, 0.0, double(t) * 0.1});
            latestScanner.sample(sentry, t, 4'000'000'000ULL + t * 1'000'000ULL);
        }
        std::vector<Scan> latestScans;
        const uint64_t readWall1 = 4'100'000'000ULL;
        require(latestScanner.read(latestScans, readWall1, true, true) && !latestScans.empty(),
                "Expected latest triple-buffer snapshot");
        require(latestScans[0].stamp == readWall1 && latestScans[0].endOfSweep && latestScans[0].points.size() == 384,
                "Expected real-time wall timestamp and full ray slice");
        Vec expectedLatestGyro;
        const Vec omegaLatest{0.0, 0.0, 10.0};
        mju_rotVecQuat(expectedLatestGyro.data(), omegaLatest.data(), invQuat(0.0).data());
        checkVec(latestScans[0].motion[0].sample.gyro, expectedLatestGyro, 1e-5, "tripleBuffer.latestGyro");
        const uint64_t readWall2 = 4'105'000'000ULL;
        require(latestScanner.read(latestScans, readWall2, false, false) && latestScans[0].stamp == readWall2 &&
                    latestScans[0].points.empty(),
                "Expected repeated read of latest snapshot on real-time clock");

        // 5. Verify physically exact real-time IMU kinematics under slow-motion RTF = 0.5.
        Scanner rtfHalfScanner(sentry);
        rtfHalfScanner.enabled = true;
        Scanner rtfHalfZero(sentry, zeroMounts);
        rtfHalfZero.enabled = true;
        constexpr uint64_t kWallStepNs = 5'000'000ULL;
        constexpr double kDtWall = 0.005;
        double integratedYaw = 0.0;
        double startYaw = 0.0, endYaw = 0.0;
        Vec sumCentripetalLidar{};
        int steadySamples = 0;
        for (int k = 0; k < 60; ++k) {
            const uint64_t simTick = uint64_t((5 * k) / 2);
            const uint64_t wallNs = 5'000'000'000ULL + uint64_t(k) * kWallStepNs;
            const double yaw = omegaZ * (double(simTick) * 1e-3);
            setRootMotion(sentry, yaw, omega);
            rtfHalfScanner.sample(sentry, simTick, wallNs);
            rtfHalfZero.sample(sentry, simTick, wallNs);
            std::vector<Scan> sOff, sZero;
            require(rtfHalfScanner.read(sOff, wallNs, (k % 2) == 1, (k % 20) == 19), "Expected RTF=0.5 sample");
            require(rtfHalfZero.read(sZero, wallNs, false, false), "Expected RTF=0.5 zero-offset sample");
            if (k == 30) startYaw = yaw;
            if (k >= 30 && k < 50) {
                Quat qYaw{std::cos(yaw * 0.5), 0.0, 0.0, std::sin(yaw * 0.5)};
                Quat qTotal;
                mju_mulQuat(qTotal.data(), qYaw.data(), qMount.data());
                Vec gyroWorld;
                mju_rotVecQuat(gyroWorld.data(), sOff[0].motion[0].sample.gyro.data(), qTotal.data());
                checkNear(gyroWorld[2], 0.5 * omegaZ, 0.15, "rtfHalf.gyroWorldZ");
                integratedYaw += gyroWorld[2] * kDtWall;

                Vec diff;
                mju_sub3(diff.data(), sOff[0].motion[0].sample.force.data(), sZero[0].motion[0].sample.force.data());
                for (int c = 0; c < 3; ++c) sumCentripetalLidar[c] += diff[c];
                ++steadySamples;
            }
            if (k == 50) endYaw = yaw;
        }
        checkNear(integratedYaw, endYaw - startYaw, 0.02, "rtfHalf.integratedYaw");
        Vec omegaHalf{0.0, 0.0, 0.5 * omegaZ};
        Vec vHalf, aCentWorld, aCentLidar, meanCentLidar;
        Vec r0Half = worldArm(0.0);
        mju_cross(vHalf.data(), omegaHalf.data(), r0Half.data());
        mju_cross(aCentWorld.data(), omegaHalf.data(), vHalf.data());
        mju_rotVecQuat(aCentLidar.data(), aCentWorld.data(), invQuat(0.0).data());
        for (int c = 0; c < 3; ++c) meanCentLidar[c] = sumCentripetalLidar[c] / double(steadySamples);
        checkVec(meanCentLidar, aCentLidar, 0.05, "rtfHalf.centripetalDiff");

        // 5b. Smooth RTF transition (1.0 -> 0.5) at high constant linear velocity (3 m/s) must produce ZERO pseudo-accel spike.
        Scanner rtfDropScanner(sentry);
        rtfDropScanner.enabled = true;
        setTunnelSentryNeutralJoints(sentry);
        const Vec cruiseVel{3.0, 0.0, 0.0};
        uint64_t dropTick = 0;
        uint64_t dropWall = 6'000'000'000ULL;
        std::vector<Scan> dropScans;
        for (int k = 0; k < 40; ++k) {
            dropTick += (k < 15) ? 5ULL : ((k % 2) == 0 ? 2ULL : 3ULL);
            dropWall += kWallStepNs;
            setRootMotion(sentry, 0.0, {0, 0, 0}, cruiseVel);
            rtfDropScanner.sample(sentry, dropTick, dropWall);
            require(rtfDropScanner.read(dropScans, dropWall, false, false), "Expected RTF-drop sample");
            checkVec(dropScans[0].motion[0].sample.force, expectedGravityLidar, 1e-3, "rtfDrop.noPseudoAccel");
        }

        // 6. Verify pause/resume with high linear velocity (3 m/s) NEVER injects +-10..61 G spikes
        //    on ANY tick during pause (including k==4 25ms zeroing) OR on resume first tick!
        Scanner pauseScanner(sentry);
        pauseScanner.enabled = true;
        std::vector<Scan> pauseScans;
        uint64_t pauseTick = 0;
        uint64_t pauseWall = 7'000'000'000ULL;
        for (int k = 0; k < 10; ++k) {
            pauseTick = uint64_t(5 * (k + 1));
            pauseWall += kWallStepNs;
            setRootMotion(sentry, 0.0, {0, 0, 0}, cruiseVel);
            pauseScanner.sample(sentry, pauseTick, pauseWall);
            require(pauseScanner.read(pauseScans, pauseWall, false, false), "Expected pre-pause sample");
            checkVec(pauseScans[0].motion[0].sample.force, expectedGravityLidar, 1e-3, "pause.preForce");
        }
        // Freeze simTick while robot still holds 3 m/s linear velocity in world (like Stage 6 pause / GDB halt).
        for (int k = 0; k < 10; ++k) {
            pauseWall += kWallStepNs;
            require(pauseScanner.read(pauseScans, pauseWall, (k % 2) == 1, k == 9), "Expected paused real-time sample");
            require(pauseScans[0].stamp == pauseWall, "Expected monotonic real-time stamp during pause");
            // EVERY tick including k==4 (25ms zeroing) must report pure gravity with ZERO impulse!
            checkVec(pauseScans[0].motion[0].sample.force, expectedGravityLidar, 1e-3, "pause.tickForceNoSpike");
        }
        require(pauseScans[0].points.size() == 384 && pauseScans[0].endOfSweep, "Expected rays during pause");
        checkVec(pauseScans[0].motion[0].sample.gyro, {0, 0, 0}, 1e-6, "pause.gyroZero");
        // Resume at RTF = 1.0 with BOTH 3 m/s linear velocity AND spin: first tick must recover gyro cleanly with ZERO force spike!
        pauseTick += 5;
        pauseWall += kWallStepNs;
        const double resumeYaw = omegaZ * 0.005;
        setRootMotion(sentry, resumeYaw, omega, cruiseVel);
        pauseScanner.sample(sentry, pauseTick, pauseWall);
        require(pauseScanner.read(pauseScans, pauseWall, false, false), "Expected resumed sample");
        Vec expectedResumeGyro;
        mju_rotVecQuat(expectedResumeGyro.data(), omega.data(), invQuat(resumeYaw).data());
        checkVec(pauseScans[0].motion[0].sample.gyro, expectedResumeGyro, 1e-5, "pause.resumedGyro");
        checkVec(pauseScans[0].motion[0].sample.force, expectedGravityLidar, 1e-3, "pause.resumedFirstTickForceNoSpike");

        // 7. Verify host robot geoms are excluded by body_rootid even when contype/conaffinity are non-default (e.g. visual 0/0).
        {
            World customMask(assets, cache, "lab_flat", "tunnel_sentry", 7, noBoards, Json::object());
            int rootJoint = mj_name2id(customMask.model.get(), mjOBJ_JOINT, "r0_root_free");
            int hostRoot = customMask.model->body_rootid[customMask.model->jnt_bodyid[rootJoint]];
            int modified = 0;
            for (int i = 0; i < customMask.model->ngeom; ++i) {
                if (customMask.model->body_rootid[customMask.model->geom_bodyid[i]] == hostRoot) {
                    customMask.model->geom_contype[i] = 0;
                    customMask.model->geom_conaffinity[i] = 0;
                    ++modified;
                }
            }
            require(modified > 0, "Expected host robot geoms");
            Scanner maskScanner(customMask);
            maskScanner.enabled = true;
            setTunnelSentryNeutralJoints(customMask);
            setRootMotion(customMask, 0.0, {0, 0, 0});
            maskScanner.sample(customMask, 1, 7'500'000'000ULL);
            std::vector<Scan> maskScans;
            require(maskScanner.read(maskScans, 7'500'000'000ULL, true, false), "Expected mask scan");
            int closeSelfHits = 0;
            for (const auto &pt : maskScans[0].points) {
                if (pt.intensity > 0 && mju_norm3(pt.position.data()) < 0.30) ++closeSelfHits;
            }
            require(closeSelfHits == 0, "Host robot visual geom must be excluded by hostRootBody");
        }

        // 8. Verify split readImu() + castRays() matches combined read() bit-for-bit
        //    and delivers IMU before mj_multiRay executes on even raycasting ticks.
        Scanner combinedScanner(sentry);
        combinedScanner.enabled = true;
        Scanner splitScanner(sentry);
        splitScanner.enabled = true;
        {
            std::vector<Scan> emptyScans;
            splitScanner.castRays(emptyScans, true);
            require(emptyScans.empty(), "castRays before first snapshot must be a no-op");
        }
        sentry.syncRemote({{"robots", {{
            {"robotId", 103},
            {"position", {{"x", 1.6}, {"y", 0.0}, {"z", 0.55}}},
            {"radiusM", 0.55},
            {"halfHeightM", 0.55},
        }}}});
        setTunnelSentryNeutralJoints(sentry);
        std::vector<Scan> combinedScans, splitScans;
        int imuDeliveredBeforeRays = 0;
        int rayTicksChecked = 0;
        int totalNonZeroHits = 0;
        for (int step = 1; step <= 25; ++step) {
            const uint64_t simTick = uint64_t(5 * step);
            const uint64_t wallNs = 8'000'000'000ULL + uint64_t(step) * kWallStepNs;
            const bool doRays = (step % 2) == 0;
            const bool sweepEnd = (step % 20) == 0;
            if (step == 10) {
                sentry.syncRemote({{"robots", {{
                    {"robotId", 103},
                    {"position", {{"x", 1.2}, {"y", 0.15}, {"z", 0.55}}},
                    {"radiusM", 0.42},
                    {"halfHeightM", 0.48},
                }}}});
            }
            setRootMotion(sentry, omegaZ * double(simTick) * 1e-3, omega);
            combinedScanner.sample(sentry, simTick, wallNs);
            splitScanner.sample(sentry, simTick, wallNs);

            require(combinedScanner.read(combinedScans, wallNs, doRays, sweepEnd), "Expected combined read");
            require(splitScanner.readImu(splitScans, wallNs), "Expected split readImu");
            require(splitScans.size() == combinedScans.size() && !splitScans.empty(), "Sensor count mismatch");

            for (size_t i = 0; i < splitScans.size(); ++i) {
                require(splitScans[i].sensor == combinedScans[i].sensor, "Split sensor index mismatch");
                require(splitScans[i].stamp == wallNs && splitScans[i].stamp == combinedScans[i].stamp, "Split stamp mismatch");
                require(splitScans[i].points.empty() && !splitScans[i].endOfSweep,
                        "readImu must not cast rays or set endOfSweep before castRays()");
                require(splitScans[i].motion.size() == 1 && combinedScans[i].motion.size() == 1, "Expected 1 IMU motion");
                const auto &sm0 = splitScans[i].motion[0];
                const auto &cm0 = combinedScans[i].motion[0];
                require(sm0.stamp == cm0.stamp && sm0.sample.gyro == cm0.sample.gyro && sm0.sample.force == cm0.sample.force,
                        "Split readImu motion must be bit-identical to combined read");
            }
            ++imuDeliveredBeforeRays;

            if (doRays) {
                const auto preRayMotion = splitScans[0].motion[0];
                splitScanner.castRays(splitScans, sweepEnd);
                ++rayTicksChecked;
                require(splitScans[0].motion[0].stamp == preRayMotion.stamp &&
                            splitScans[0].motion[0].sample.gyro == preRayMotion.sample.gyro &&
                            splitScans[0].motion[0].sample.force == preRayMotion.sample.force,
                        "castRays must not alter previously computed IMU motion");
                for (size_t i = 0; i < splitScans.size(); ++i) {
                    require(splitScans[i].endOfSweep == combinedScans[i].endOfSweep, "Split endOfSweep mismatch");
                    require(splitScans[i].points.size() == 384 && splitScans[i].points.size() == combinedScans[i].points.size(),
                            "Split point count mismatch");
                    for (size_t p = 0; p < splitScans[i].points.size(); ++p) {
                        const auto &sp = splitScans[i].points[p];
                        const auto &cp = combinedScans[i].points[p];
                        require(sp.position == cp.position && sp.intensity == cp.intensity && sp.tag == cp.tag,
                                "Split castRays point cloud must be bit-identical to combined read");
                        if (sp.intensity > 0) ++totalNonZeroHits;
                    }
                }
            } else {
                for (size_t i = 0; i < splitScans.size(); ++i) {
                    require(combinedScans[i].points.empty() && !combinedScans[i].endOfSweep,
                            "Expected no points on odd tick");
                }
            }
        }
        require(imuDeliveredBeforeRays == 25 && rayTicksChecked == 12 && totalNonZeroHits > 0,
                "Expected full split-phase coverage with real ray hits");

        std::cout << "OK  lidar_imu_test (gravity=" << staticScan.motion[0].sample.force[0] << ","
                  << staticScan.motion[0].sample.force[1] << "," << staticScan.motion[0].sample.force[2]
                  << " centripetalDiff=" << actualDiff[0] << "," << actualDiff[1] << "," << actualDiff[2]
                  << " tangentialDiff=" << actualTang[0] << "," << actualTang[1] << "," << actualTang[2]
                  << " rtf0.5Yaw=" << integratedYaw << "/" << (endYaw - startYaw)
                  << " splitHits=" << totalNonZeroHits << ")\n";
        return 0;
    } catch (const std::exception &e) {
        std::cerr << "FAIL lidar_imu_test: " << e.what() << '\n';
        return 1;
    }
}
