#include "http.hpp"

namespace sm {
// Both endpoints belong to the current session. Close the pair as soon as either
// endpoint disappears, the remote client leaves or its debug service stops.
class Lan::Bridge {
    using Endpoint = std::pair<string, int>;
    struct Link {
        Socket remote, local;
        string address;
        int port;
        std::atomic<bool> done{false};
        std::thread inbound, outbound;
        void stop() {
            if (done.exchange(true)) return;
            interrupt(remote);
            interrupt(local);
        }
        void copy(Socket &from, Socket &to) {
            std::array<char, 65536> bytes;
            asio::error_code ec;
            while (!done) {
                auto n = from.read_some(asio::buffer(bytes), ec);
                if (ec || !n) break;
                asio::write(to, asio::buffer(bytes.data(), n), ec);
                if (ec) break;
            }
            stop();
        }
        Link(Socket peer, int port) : remote(std::move(peer)), local(connectTo(port, 0ms)),
            address(remote.remote_endpoint().address().to_string()), port(port) {
            asio::error_code ec;
            remote.set_option(Tcp::no_delay(true), ec);
            try {
                inbound = std::thread([this] { copy(remote, local); });
                outbound = std::thread([this] { copy(local, remote); });
            } catch (...) {
                stop();
                if (inbound.joinable()) inbound.join();
                if (outbound.joinable()) outbound.join();
                throw;
            }
        }
        ~Link() {
            stop();
            if (inbound.joinable()) inbound.join();
            if (outbound.joinable()) outbound.join();
        }
    };
    std::map<Endpoint, Listener> listeners;
    std::vector<std::unique_ptr<Link>> links;
    std::jthread worker;
public:
    Bridge(Session &session, Strings addresses, Log &log) : worker([this, &session, &log, addresses](std::stop_token stop) {
        while (!stop.stop_requested()) {
            // Single-controller lease boundary: ONLY the active remote controller IP may forward
            // OpenOCD and USB/IP ports; read-only LAN observers never get hardware debug access.
            const auto controllerIp = session.remoteController();
            const auto ports = session.ports();
            std::vector<std::unique_ptr<Link>> expired;
            for (auto it = links.begin(); it != links.end();) {
                auto &link = *it;
                if (link->done || !controllerIp || *controllerIp != link->address || !ports.contains(link->port)) {
                    link->stop();
                    expired.push_back(std::move(link));
                    it = links.erase(it);
                } else {
                    ++it;
                }
            }
            std::erase_if(listeners, [&](auto &p) { return !ports.contains(p.first.second); });
            for (auto &address : addresses) for (auto port : ports) {
                try {
                    Endpoint key{address, port};
                    if (!listeners.contains(key)) {
                        Listener listener(io());
                        listen(listener, uint16_t(port), asio::ip::make_address_v4(address));
                        listeners.emplace(key, std::move(listener));
                    }
                    // Drain multiple pending connections per tick so an unpaired host cannot starve the controller.
                    for (int accepts = 0; accepts < 16; ++accepts) {
                        Socket socket(io());
                        asio::error_code ec;
                        listeners.at(key).accept(socket, ec);
                        if (ec) break;
                        asio::error_code epEc;
                        const auto ep = socket.remote_endpoint(epEc);
                        if (!epEc && controllerIp && links.size() < 24 && ep.address().to_string() == *controllerIp) {
                            links.push_back(std::make_unique<Link>(std::move(socket), port));
                        }
                    }
                } catch (const std::exception &error) { log.write("LAN", error.what(), true); }
            }
            expired.clear();
            std::this_thread::sleep_for(50ms);
        }
    }) {}
};
Lan::Lan(const Options &opts, Log &log, Session &session) : opts(opts), log(log), session(session) {}
Lan::~Lan() = default;
Json Lan::info(string_view grant) {
    std::lock_guard lock(gate);
    Json value = {{"enabled", bool(external)}, {"addresses", addresses}, {"pairingCode", nullptr}};
    if (external) {
        try { session.controller(grant, true)(); value["pairingCode"] = pairing; }
        catch (const Forbidden &) { /* A follower may still close LAN access. */ }
    }
    return value;
}
void Lan::configure(bool enabled, int port, const Assets::Authorize &check) {
    std::lock_guard lock(gate);
    if (check) check();
    if (bool(external) == enabled) return;
    if (!enabled) {
        // Revoke any remote controller authorization BEFORE tearing down the external listener
        // so in-flight HTTP requests (e.g. /v1/assets/commit) cannot commit during shutdown.
        session.revokeRemote();
        pairing.clear();
        addresses.clear();
        bridge.reset();
        external.reset();
        return;
    }
    if (!opts.canEnableLan()) throw Forbidden();
    // In a test run exercise the same pairing endpoint on a second ephemeral
    // loopback port. There are no other interfaces to bridge in this mode.
    auto ips = opts.ephemeralSensors ? Strings{"127.0.0.1"} : lanAddresses(opts.lanScope);
    require(!ips.empty(), "No active LAN interface matches the selected address range");
    const auto secret = randomToken();
    auto listener = std::make_unique<Http>(opts, log, session, *this, ips, secret);
    const int requested = opts.ephemeralSensors ? 0 : port;
    listener->start(requested, requested);
    if (check) check();
    if (!opts.ephemeralSensors) bridge = std::make_unique<Bridge>(session, ips, log);
    for (auto &ip : ips) addresses.push_back(ip + ":" + to_string(listener->port));
    pairing = secret;
    external = std::move(listener);
}
} // namespace sm
