#pragma once
#include "usbip.hpp"
#include "core/socket.hpp"

namespace sm::usbip {
Socket connect(asio::io_context &, const string &host, int port, std::chrono::milliseconds timeout);
Imported importSocket(Socket &, const string &bus);
} // namespace sm::usbip
