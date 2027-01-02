#include "arena_coordinate_frame.hpp"
#include "core_ik.hpp"
#include "frame_delay.hpp"
#include "json.hpp"
#include "props.hpp"

#include <chrono>
#include <climits>
#include <cmath>
#include <iostream>
#include <limits>
#include <stdexcept>

namespace {
void check(bool ok, const char *msg) {
    if (!ok) throw std::runtime_error(msg);
}
} // namespace

int main() try {
    // 1. json::Value::asInt() clamps out-of-range doubles without UB.
    {
        const render::json::Value huge(1e30);
        const render::json::Value negHuge(-1e30);
        const render::json::Value nanVal(std::numeric_limits<double>::quiet_NaN());
        const render::json::Value infVal(std::numeric_limits<double>::infinity());
        check(huge.asInt() == INT_MAX, "Huge positive double did not clamp to INT_MAX");
        check(negHuge.asInt() == INT_MIN, "Huge negative double did not clamp to INT_MIN");
        check(nanVal.asInt(42) == 42, "NaN did not return fallback");
        check(infVal.asInt(7) == 7, "Infinity did not return fallback");
    }

    // 2. FrameDelay zero-dimension & short-stride safety (no divide-by-zero).
    {
        render::FrameDelay delay;
        const uint8_t px[4]{1, 2, 3, 4};
        bool called = false;
        auto cb = [&](const uint8_t *, unsigned, uint64_t) { called = true; };
        const auto t0 = std::chrono::steady_clock::now();
        delay.submit(px, 4, 0, 10, 1, 50, cb, t0);
        delay.submit(px, 4, 4, 0, 2, 50, cb, t0);
        delay.submit(px, 2, 4, 1, 3, 50, cb, t0);
        delay.submit(nullptr, 4, 4, 1, 4, 50, cb, t0);
        delay.poll(0, 50, cb, t0 + std::chrono::milliseconds(100));
        check(!called, "Invalid FrameDelay inputs should be safely ignored");
    }

    // 3. core_ik singular / degenerate configurations never yield NaN/Inf angles.
    {
        const core_ik::Pose targets[] = {
            {0.0, 0.0, 0.0, 0.0, 0.0, 0.0},
            {10000.0, 10000.0, 10000.0, 180.0, 90.0, 180.0},
            {-500.0, 0.0, 200.0, 0.0, 90.0, 0.0},
            {0.0, 0.0, 620.0, 45.0, 30.0, -60.0},
        };
        for (const auto &target : targets) {
            core_ik::Pose angles{0.0, 0.0, 0.0, 0.0, 0.0, 0.0};
            const double residual = core_ik::solve(target, angles, 0);
            for (double a : angles) check(std::isfinite(a), "core_ik returned non-finite angle");
            check(std::isfinite(residual), "core_ik returned non-finite residual");
        }
        // Directly exercise solveFrom with a zero/singular goal frame.
        core_ik::Frame zeroGoal{};
        core_ik::Pose angles{0.0, 0.0, 0.0, 0.0, 0.0, 0.0};
        const double r = core_ik::solveFrom(zeroGoal, angles, 0, 20);
        for (double a : angles) check(std::isfinite(a), "core_ik::solveFrom returned non-finite angle");
        check(std::isfinite(r), "core_ik::solveFrom returned non-finite residual");
    }

    // 4. PropState::assemble(4) is strictly bounded and reliably finds a valid pose on both teams.
    for (int side = 0; side < 2; ++side) {
        PropState props;
        props.team = side;
        const auto t0 = std::chrono::steady_clock::now();
        props.assemble(4);
        const auto elapsedMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - t0).count();
        check(elapsedMs < 1500, "PropState::assemble(4) took too long");
        for (int team = 0; team < 2; ++team) {
            for (double v : props.core[team].pose) check(std::isfinite(v), "assemble produced non-finite pose");
        }
    }

    // 5. Single-source ArenaCoordinateFrame invariants (C++17 parity with TS).
    {
        const auto f7 = sm::coords::getArenaCoordinateFrame("rmuc2027_7v7");
        check(f7.originMode == sm::coords::ArenaOriginMode::RedBottomLeft, "7V7 originMode mismatch");
        check(f7.bounds.minX == 0.f && f7.bounds.maxX == 28.f && f7.bounds.minY == 0.f && f7.bounds.maxY == 15.f,
              "7V7 bounds mismatch");
        check(f7.centerYUp[0] == 14.f && f7.centerYUp[1] == 0.f && f7.centerYUp[2] == -7.5f,
              "7V7 glTF center mismatch");
        const auto f3 = sm::coords::getArenaCoordinateFrame("rmul2027_3v3");
        check(f3.centerYUp[0] == 6.f && f3.centerYUp[2] == -4.f, "3V3 glTF center mismatch");
        const auto f1 = sm::coords::getArenaCoordinateFrame("rmul2027_1v1");
        check(f1.centerYUp[0] == 2.5f && f1.centerYUp[2] == -2.5f, "1V1 glTF center mismatch");
        const auto lab = sm::coords::getArenaCoordinateFrame("lab_flat");
        check(lab.originMode == sm::coords::ArenaOriginMode::Center && lab.centerYUp[0] == 0.f && lab.centerYUp[2] == 0.f,
              "lab_flat center mismatch");
        const std::array<float, 3> p{2.389f, 7.5f, 1.3203f};
        const auto yUp = sm::coords::zUpToYUp(p);
        check(yUp[0] == 2.389f && yUp[1] == 1.3203f && yUp[2] == -7.5f, "zUpToYUp mismatch");
        const auto back = sm::coords::yUpToZUp(yUp);
        check(back[0] == p[0] && back[1] == p[1] && back[2] == p[2], "yUpToZUp round-trip mismatch");
        check(std::abs(sm::coords::worldYawRadToRefereeHeadingDeg(sm::coords::kPi * 0.5) - 0.0) < 1e-6, "0x0203 North != 0");
        check(std::abs(sm::coords::worldYawRadToRefereeHeadingDeg(0.0) - 90.0) < 1e-6, "0x0203 East != 90");
        check(std::abs(sm::coords::worldYawRadToRefereeHeadingDeg(-sm::coords::kPi * 0.5) - 180.0) < 1e-6, "0x0203 South != 180");
        check(std::abs(sm::coords::worldYawRadToRefereeHeadingDeg(sm::coords::kPi) - 270.0) < 1e-6, "0x0203 West != 270");
    }

    return 0;
} catch (const std::exception &e) {
    std::cerr << e.what() << '\n';
    return 1;
}
