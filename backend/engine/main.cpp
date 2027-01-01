#include "cli/entry.hpp"
#include "cli/launch.hpp"
#include "cli/registration.hpp"
#include "server/http.hpp"
#include <csignal>

namespace sm::cli {
namespace {
volatile std::sig_atomic_t stopping = 0;
void stop(int) { stopping = 1; }

struct WebLibrary {
    WebLibrary() {
        if (!mg_init_library(MG_FEATURES_WEBSOCKET)) throw std::runtime_error("Cannot initialize HTTP/WebSocket");
    }
    ~WebLibrary() { mg_exit_library(); }
};
} // namespace

int serve(Options opts, Launch mode) {
    std::signal(SIGINT, stop);
    std::signal(SIGTERM, stop);
#ifndef _WIN32
    std::signal(SIGPIPE, SIG_IGN);
#endif
    string registrationError;
    if (mode == Launch::Desktop) {
        try {
            registerEngine();
            opts.protocolRegistered = true;
        } catch (const std::exception &error) { registrationError = error.what(); }
    }

    std::optional<FileLock> instance;
    if (!opts.embedded) {
        try { instance.emplace(opts.data / ".engine.lock"); }
        catch (const FileBusy &) {
            if (mode == Launch::CommandLine) throw;
            if (mode == Launch::Desktop) openWebPage();
            return 0;
        }
    }
    if (!opts.isolated && !opts.protocolRegistered) opts.protocolRegistered = engineRegistered();
    fs::create_directories(opts.cache);
    Log log(opts.logs);
    if (!registrationError.empty()) log.write("REGISTRATION", registrationError, true);

    WebLibrary library;
    Session session(opts, log);
    Lan lan(opts, log, session);
    Http http(opts, log, session, lan);
    http.start(opts.port, opts.lastPort);
    if (opts.allowLan) lan.configure(true, http.port);
    const string message = "SimMaster.Engine listening on http://127.0.0.1:" + to_string(http.port) +
                           " (ws://127.0.0.1:" + to_string(http.port) + "/ws)";
    log.write("SERVER", message);
    if (mode == Launch::CommandLine) std::cout << message << std::endl;
    if (mode == Launch::Desktop) {
        try { openWebPage(); }
        catch (const std::exception &error) { log.write("BROWSER", error.what(), true); }
    }
    auto lastActive = Clock::now();
    while (!stopping && !http.exit && !(opts.exitOnEof && stdinClosed())) {
        if (session.tick()) lastActive = Clock::now();
        if (!opts.keepAlive && Clock::now() - lastActive >= opts.idle) break;
        std::this_thread::sleep_for(4ms);
    }
    return 0;
}
} // namespace sm::cli

int main(int argc, char **argv) {
    try {
        return sm::cli::dispatchEngine(sm::arguments(argc, argv));
    } catch (const std::exception &error) {
        std::cerr << "SimMaster.Engine: " << error.what() << std::endl;
        return 1;
    }
}
