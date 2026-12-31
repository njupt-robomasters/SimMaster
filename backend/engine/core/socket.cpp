#include "socket.hpp"

namespace sm {
asio::io_context &io() {
    static asio::io_context context;
    return context;
}
void listen(Listener &acceptor, uint16_t port, Address address) {
    acceptor.open(Tcp::v4());
#ifndef _WIN32
    acceptor.set_option(Listener::reuse_address(true));
#endif
    acceptor.bind({address, port});
    acceptor.listen();
    acceptor.non_blocking(true);
}
Socket acceptUntil(Listener &acceptor, Clock::time_point deadline, const std::function<bool()> &alive) {
    while (Clock::now() < deadline && alive()) {
        asio::error_code ec;
        Socket socket(io());
        acceptor.accept(socket, ec);
        if (!ec) {
            socket.set_option(Tcp::no_delay(true));
            return socket;
        }
        if (ec != asio::error::would_block && ec != asio::error::try_again) throw std::system_error(ec);
        std::this_thread::sleep_for(4ms);
    }
    throw std::runtime_error("Local channel unavailable");
}
Socket connectTo(int port, std::chrono::milliseconds timeout) {
    require(port > 0 && port <= 65535, "Invalid local port");
    const auto deadline = Clock::now() + timeout;
    do {
        Socket socket(io());
        asio::error_code ec;
        socket.connect({loopback(), uint16_t(port)}, ec);
        if (!ec) {
            socket.set_option(Tcp::no_delay(true));
            return socket;
        }
        if (Clock::now() >= deadline) throw std::system_error(ec);
        std::this_thread::sleep_for(25ms);
    } while (true);
}
void interrupt(Socket &socket) {
    asio::error_code ignored;
    socket.shutdown(Socket::shutdown_both, ignored);
}
void timeouts(Socket &socket, int milliseconds) {
#ifdef _WIN32
    DWORD duration = milliseconds;
#else
    timeval duration{milliseconds / 1000, (milliseconds % 1000) * 1000};
#endif
    for (auto option : {SO_RCVTIMEO, SO_SNDTIMEO}) {
        if (setsockopt(socket.native_handle(), SOL_SOCKET, option, reinterpret_cast<const char *>(&duration), sizeof(duration)))
            throw std::runtime_error("Socket timeout setup failed");
    }
}
} // namespace sm
