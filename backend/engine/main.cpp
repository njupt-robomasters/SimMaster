#include "engine_version.hpp"
#include "server/http.hpp"
#include <csignal>

namespace sm {
namespace {
volatile std::sig_atomic_t stopping = 0;
void stop(int) { stopping = 1; }
int number(string_view text, int min, int max) {
    int result = 0;
    auto [end, error] = std::from_chars(text.data(), text.data() + text.size(), result);
    require(error == std::errc{} && end == text.data() + text.size() && result >= min && result <= max, "Invalid numeric option");
    return result;
}
}
Options::Options(const Strings &args) {
    data = root / "user_data";
    qemu = root / "runtime" / "qemu";
    render = root / "runtime" / "render" / exe("render");
    assets = root / "assets";
    for (size_t i = 0; i < args.size(); ++i) {
        auto sep = args[i].find('=');
        auto key = args[i].substr(0, sep);
        if (key == "--exit-on-stdin-eof") exitOnEof = true;
        else if (key == "--keep-alive") keepAlive = true;
        else if (key == "--allow-lan") allowLan = true;
        else if (key == "--loopback-only") loopbackOnly = ephemeralSensors = true;
        else if (key == "--ephemeral-sensors") ephemeralSensors = true;
        else if (key == "--no-auto-mount") noAutoMount = true;
        else if (key == "--headless" || key == "--headless=new" || key == "--no-activate" || key == "--mute-audio") continue;
        else {
            require(sep != string::npos || i + 1 < args.size(), "Missing option value");
            auto value = sep != string::npos ? args[i].substr(sep + 1) : args[++i];
            if (key == "--port") port = number(value, 0, 65535);
            else if (key == "--session-token") {
                require(value.size() == 64 && value.find_first_not_of("0123456789abcdefABCDEF") == value.npos,
                        "Expected a 32-byte hex session token");
                token = value;
                embedded = true;
            } else if (key == "--idle-timeout-ms") idle = std::chrono::milliseconds(number(value, 1, 86400000));
            else if (key == "--allow-origin") {
                if (value.ends_with('/')) value.pop_back();
                require(trustedOrigin(value, *this, true), "Expected a trusted HTTP(S) origin");
                origins.insert(lower(value));
            } else {
                const auto path = fs::absolute(pathOf(value));
                if (key == "--config-dir") data = path;
                else if (key == "--cache-dir") cache = path;
                else if (key == "--log-dir") logs = path;
                else if (key == "--assets-dir") assets = path;
                else if (key == "--qemu-dir") qemu = path;
                else if (key == "--render-path") render = path;
                else throw std::invalid_argument("Unknown option");
            }
        }
    }
    require(!allowLan || (!embedded && !loopbackOnly), "LAN access requires a standalone engine");
    if (embedded) { port = 0; keepAlive = true; }
    else token = randomToken();
    if (logs.empty()) logs = data / "logs";
    if (cache.empty()) cache = data / "cache";
}
int serve(const Options &opts) {
    std::optional<FileLock> instance;
    if (!opts.embedded) instance.emplace(opts.data / ".engine.lock");
    fs::create_directories(opts.cache);
    Log log(opts.logs);
    Session session(opts, log);
    Lan lan(opts, log, session);
    Http http(opts, log, session, lan);
    http.start(opts.port);
    if (opts.allowLan) lan.configure(true, http.port);
    const string message = "SimMaster.Engine listening on http://127.0.0.1:" + to_string(http.port) +
                           " (ws://127.0.0.1:" + to_string(http.port) + "/ws)";
    log.write("SERVER", message);
    std::cout << message << std::endl;
    auto lastActive = Clock::now();
    while (!stopping && !http.exit && !(opts.exitOnEof && stdinClosed())) {
        if (session.tick()) lastActive = Clock::now();
        if (!opts.keepAlive && Clock::now() - lastActive >= opts.idle) break;
        std::this_thread::sleep_for(4ms);
    }
    return 0;
}
} // namespace sm
int main(int argc, char **argv) {
    using namespace sm;
    try {
        auto args = arguments(argc, argv);
        if (!args.empty() && (args.front() == "--version" || args.front() == "-v")) {
            std::cout << ENGINE_VERSION << std::endl;
            return 0;
        }
        if (!args.empty() && (args.front() == "--help" || args.front() == "-h")) {
            std::cout << "SimMaster.Engine [--port 0..65535] [--session-token HEX] [--allow-origin URL]\n"
                         "  [--allow-lan | --loopback-only] [--ephemeral-sensors] [--keep-alive] [--idle-timeout-ms 30000] [--exit-on-stdin-eof]\n"
                         "  [--assets-dir DIR] [--config-dir DIR] [--cache-dir DIR] [--log-dir DIR] [--qemu-dir DIR] [--render-path FILE]\n";
            return 0;
        }
        std::signal(SIGINT, stop);
        std::signal(SIGTERM, stop);
#ifndef _WIN32
        std::signal(SIGPIPE, SIG_IGN);
#endif
        const Options opts(args);
        mg_init_library(MG_FEATURES_WEBSOCKET);
        int result = serve(opts);
        mg_exit_library();
        return result;
    } catch (const std::exception &error) {
        std::cerr << "SimMaster.Engine: " << error.what() << std::endl;
        return 1;
    }
}
