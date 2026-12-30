#pragma once
#include "base.hpp"

namespace sm {
class Metrics {
    uint64_t idle = 0, elapsed = 0;
    Clock::time_point next{};
    double cpu = -1, memory = -1;
public:
    void sample(const std::vector<int> &children);
    void append(Json &data) const;
};
bool debugConnected(const std::set<int> &ports, const std::vector<int> &processes);
} // namespace sm
