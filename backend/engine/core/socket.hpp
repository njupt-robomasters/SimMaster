#pragma once
#include "base.hpp"
#include <asio.hpp>

namespace sm {
using Tcp = asio::ip::tcp;
using Udp = asio::ip::udp;
using Socket = Tcp::socket;
using Listener = Tcp::acceptor;
using Address = asio::ip::address_v4;
inline Address loopback() { return Address::loopback(); }
// Winsock accepts shorthand such as 1.2.3. Keep all user-facing IPv4 inputs canonical.
inline Address parseIpv4(const string &text, const char *message) {
    asio::error_code error;
    const auto address = asio::ip::make_address_v4(text, error);
    require(!error && address.to_string() == text, message);
    return address;
}
asio::io_context &io();
void listen(Listener &acceptor, uint16_t port = 0, Address address = loopback());
Socket acceptUntil(Listener &acceptor, Clock::time_point deadline, const std::function<bool()> &alive);
Socket connectTo(int port, std::chrono::milliseconds timeout = 3000ms);
void timeouts(Socket &socket, int milliseconds);
void interrupt(Socket &socket);
inline void send(Socket &socket, const void *data, size_t length) {
    asio::write(socket, asio::buffer(data, length));
}
inline void receive(Socket &socket, void *data, size_t length) {
    asio::read(socket, asio::buffer(data, length));
}
inline void send(Socket &socket, string_view text) { send(socket, text.data(), text.size()); }
inline void send(Socket &socket, View bytes) { send(socket, bytes.data(), bytes.size()); }
} // namespace sm
