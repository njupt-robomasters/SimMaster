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

    return 0;
} catch (const std::exception &e) {
    std::cerr << e.what() << '\n';
    return 1;
}
