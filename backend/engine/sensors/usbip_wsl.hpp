#pragma once
#include "usbip.hpp"
#include "core/process.hpp"

namespace sm::usbip {
using WslCommand = std::function<string(const Strings &,std::chrono::milliseconds,const Child::Output &)>;
std::unique_ptr<Guest> makeWslGuest(WslCommand command);
} // namespace sm::usbip
