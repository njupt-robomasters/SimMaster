#include "camera_pacer.hpp"
#include <initializer_list>
#include <stdexcept>

using namespace std::chrono_literals;
int main() {
    const auto start = std::chrono::steady_clock::time_point{}+1s;
    for (int fps : {10,60,100,120,150,240}) {
        render::CameraPacer sensor, viewport;
        sensor.configure(fps);
        viewport.configure(60);
        int images = 0, presented = 0;
        for (int i=0; i<1000; ++i) {
            auto now = start+i*1ms;
            if (sensor.consume(now,i+1)) ++images;
            if (viewport.consume(now,i+1)) ++presented;
        }
        if (images!=fps || presented!=60) throw std::runtime_error("Output clocks interfered");
        if (!sensor.consume(start+2s,2001) || sensor.consume(start+2s+1ms,2002))
            throw std::runtime_error("Late exposure caused a burst");
        if (sensor.consume(start+3s,2001)) throw std::runtime_error("Repeated an old pose");
        sensor.configure(0);
        if (sensor.consume(start+4s,4001)) throw std::runtime_error("Captured after stream stop");

        // Real-time sub-camera pacing runs strictly on wall clock even when the physical pose is static/paused.
        render::CameraPacer realtimeSensor;
        if (realtimeSensor.active()) throw std::runtime_error("Unconfigured pacer reported active");
        realtimeSensor.configure(fps);
        if (!realtimeSensor.active()) throw std::runtime_error("Configured pacer reported inactive");
        int realtimeImages = 0;
        for (int i=0; i<1000; ++i) {
            auto now = start+i*1ms;
            if (realtimeSensor.consume(now)) {
                ++realtimeImages;
                if (realtimeSensor.nextDeadline() <= now)
                    throw std::runtime_error("nextDeadline did not advance past now");
            }
        }
        if (realtimeImages!=fps) throw std::runtime_error("Real-time sensor pacer missed target FPS");
        if (!realtimeSensor.consume(start+2s) || realtimeSensor.consume(start+2s+1ms))
            throw std::runtime_error("Late real-time exposure caused a burst");
        realtimeSensor.configure(0);
        if (realtimeSensor.active() || realtimeSensor.nextDeadline() != std::chrono::steady_clock::time_point{})
            throw std::runtime_error("Stopped pacer did not clear deadline");
        if (realtimeSensor.consume(start+4s)) throw std::runtime_error("Real-time sensor captured after stop");
    }
}
