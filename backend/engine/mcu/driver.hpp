#pragma once
#include "wire.hpp"

namespace sm {
// Each binding owns a VM. Only the typed values below cross the HIL boundary.
class Driver {
    struct Vm;
    std::unique_ptr<Vm> vm;
public:
    Driver(const fs::path &root, const Json &binding);
    ~Driver();
    Driver(Driver &&) noexcept;
    Json spec() const;
    bool command(const Frame &frame, double speed);
    std::optional<std::pair<bool, double>> converter(const Frame &frame);
    void reset();
    double effort(double position, double speed, double reduction);
    Frame feedback(const string &bus, uint64_t timeUs, std::initializer_list<double> arguments);
    void sample(std::span<const double> angles, std::span<double> rows);
    void onRefereeTx(View bytes, const string &bus, uint64_t timeUs, Frames &out);
    Bytes onCanRx(const Frame &frame);
};
} // namespace sm
