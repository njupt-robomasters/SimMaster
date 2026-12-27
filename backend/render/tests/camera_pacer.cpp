#include "camera_pacer.hpp"

#include <iostream>
#include <stdexcept>

using namespace std::chrono_literals;

namespace {
void check(bool condition, const char *message) {
    if (!condition) throw std::runtime_error(message);
}
}

int main() try {
    using Clock = std::chrono::steady_clock;
    const auto start = Clock::time_point{} + 1s;
    render::CameraPacer camera;
    camera.configure(150);
    check(camera.cadence(start, 60, false) == 60, "An idle camera raised the render cadence");
    camera.pose(start);
    check(camera.cadence(start, 60, true) == 60, "RT camera raised viewport cadence");
    check(camera.cadence(start, 60, false) == 180, "Raster high-rate mode lost camera subframes");
    auto countFrames = [&](int rate, bool rt) {
        camera.configure(rate);
        int count = 0;
        for (int step = 0; step < 180; ++step) {
            const auto tick = start + 1s * step / 180.0;
            const auto time = std::chrono::time_point_cast<Clock::duration>(tick);
            camera.pose(time);
            if (camera.consume(time, rt)) ++count;
        }
        return count;
    };
    check(countFrames(150, false) == 150, "Incorrect fractional rate");
    check(countFrames(150, true) == 60, "Hardware RT camera exceeded its budget");
    check(countFrames(15, true) == 15, "Frequent poses bypassed camera settings");
    camera.configure(150);
    camera.pose(start);
    camera.backPressure(start);
    check(camera.cadence(start, 30, false) == 30, "Camera subframes persisted under GPU pressure");
    check(camera.consume(start, true) && !camera.consume(start + 18ms, true), "Pressure did not limit submissions");
    check(!camera.consume(start + 251ms, true), "Stale mount pose was reused");
    camera.pose(start + 600ms);
    check(camera.consume(start + 600ms, true) && !camera.consume(start + 601ms, true), "Late pose caused a burst");
    check(camera.consume(start + 617ms, true), "Camera failed to recover");
    camera.configure(0);
    check(!camera.consume(start + 1s, false), "Disabled camera rendered a frame");
    return 0;
} catch (const std::exception &error) {
    std::cerr << error.what() << '\n';
    return 1;
}
