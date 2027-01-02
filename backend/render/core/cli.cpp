#include "cli.hpp"
#include "file_io.hpp"
#include "venue.hpp"
#include <charconv>
#include <iostream>

namespace fs = std::filesystem;
namespace render {
static int parsePositiveInt(const std::string &s, int minVal, int maxVal) {
    int v = 0;
    const auto r = std::from_chars(s.data(), s.data() + s.size(), v);
    if (r.ec != std::errc{} || r.ptr != s.data() + s.size() || v < minVal || v > maxVal)
        throw std::runtime_error("Invalid integer argument: " + s);
    return v;
}

CliArgs parseArgs(const std::vector<std::string> &argv) {
    const int argc = static_cast<int>(argv.size());
    CliArgs o;
    for (int i = 1; i < argc; ++i) {
        std::string arg = argv[i];
        std::string inlineVal;
        if (auto eq = arg.find('='); eq != std::string::npos) {
            inlineVal = arg.substr(eq + 1);
            arg = arg.substr(0, eq);
        }
        auto nextVal = [&]() -> std::string {
            if (!inlineVal.empty()) return inlineVal;
            if (i + 1 >= argc) throw std::runtime_error("Missing value for " + arg);
            return argv[++i];
        };

        if (arg == "--help" || arg == "-h") {
            std::cout << "render [--host-port PORT] [--headless] [--list-adapters]\n"
                      << "          [--adapter auto|HARDWARE_ID] [--allow-software-adapter] [--size WxH] [--config-dir DIR]\n"
                      << "          [--log-dir DIR] [--assets-dir DIR] [--log-level debug|info|warn|error] [--log-max-mb MB]\n"
                      << "          [--asset PATH] [--arena ID] [--capture PATH.png] [--show-ui|--no-ui] [--detail-panel 1..3]\n"
                      << "          [--props-panel 0..4] [--rt off|balanced|full] [--tier low|medium|high]\n"
                      << "          [--rt-ao 0..4] [--camera 1..11] [--view 1..7] [--venue ID|none]\n"
                      << "          [--prop-events SPEC] [--no-activate] [--dx12-debug]\n";
            std::exit(0);
        }
        // Standalone renderer has no audio output or LAN discovery. Accept the shared test flags.
        if (arg == "--loopback-only" || arg == "--mute" || arg == "--mute-audio") continue;
        if (arg == "--allow-software-adapter") { o.allowSoftwareAdapter = true; continue; }
        if (arg == "--list-adapters") { o.listAdapters = true; continue; }
        if (arg == "--headless") { o.headless = true; continue; }
        if (arg == "--show-ui") { o.showUi = true; continue; }
        if (arg == "--no-ui") { o.noUi = true; continue; }
        if (arg == "--no-activate") { o.noActivate = true; continue; }
        if (arg == "--dx12-debug") { o.dx12Debug = true; continue; }
        if (arg == "--rt-fullres") { o.rtFullRes = true; continue; }

        if (arg == "--host-port") { o.hostPort = static_cast<uint16_t>(parsePositiveInt(nextVal(), 0, 65535)); }
        else if (arg == "--adapter") { o.adapter = nextVal(); }
        else if (arg == "--config-dir") { o.configDir = pathFromUtf8(nextVal()); }
        else if (arg == "--log-dir") { o.logDir = pathFromUtf8(nextVal()); }
        else if (arg == "--cache-dir") { o.cacheDir = pathFromUtf8(nextVal()); }
        else if (arg == "--assets-dir") { o.assetsDir = fs::absolute(pathFromUtf8(nextVal())); }
        else if (arg == "--log-level") {
            if (!parseLogLevel(nextVal(), o.logLevel)) throw std::runtime_error("Invalid --log-level");
            o.hasLogLevel = true;
        } else if (arg == "--log-max-mb") { o.logMaxMb = parsePositiveInt(nextVal(), 0, 65536); }
        else if (arg == "--log-retention-days") { o.logRetentionDays = parsePositiveInt(nextVal(), 0, 3650); }
        else if (arg == "--asset") { o.assetPath = fs::absolute(pathFromUtf8(nextVal())); }
        else if (arg == "--arena") { o.arenaId = nextVal(); }
        else if (arg == "--capture") { o.capturePath = fs::absolute(pathFromUtf8(nextVal())); }
        else if (arg == "--size") {
            const auto val = nextVal();
            const auto x = val.find('x');
            if (x == std::string::npos) throw std::runtime_error("Expected WxH for --size");
            o.width = static_cast<unsigned>(parsePositiveInt(val.substr(0, x), 64, 8192));
            o.height = static_cast<unsigned>(parsePositiveInt(val.substr(x + 1), 64, 8192));
            o.sizeSpecified = true;
        } else if (arg == "--tier") {
            const auto v = nextVal();
            if (v == "low" || v == "basic") o.tier = 1;
            else if (v == "medium") o.tier = 2;
            else if (v == "high") o.tier = 3;
            else throw std::runtime_error("Invalid --tier: " + v);
            o.tierSpecified = true;
        } else if (arg == "--rt") {
            const auto v = nextVal();
            if (v == "off") o.rt = 0;
            else if (v == "balanced") o.rt = 2;
            else if (v == "full") o.rt = 3;
            else throw std::runtime_error("Invalid --rt: " + v);
        } else if (arg == "--rt-ao") { o.rtAoSamples = parsePositiveInt(nextVal(), 0, 4); }
        else if (arg == "--msaa") { o.msaaOverride = nextVal(); }
        else if (arg == "--camera") { o.camera = parsePositiveInt(nextVal(), 1, 11); }
        else if (arg == "--view") { o.view = parsePositiveInt(nextVal(), 1, 7); }
        else if (arg == "--venue") {
            o.venueId = nextVal();
            if (o.venueId == "stadium") o.venueId = DefaultVenue;
            if (!validAssetId(o.venueId)) throw std::runtime_error("Invalid --venue");
        }
        else if (arg == "--detail-panel") { o.detailPanel = parsePositiveInt(nextVal(), 1, 3); }
        else if (arg == "--hint") { o.hintPreview = parsePositiveInt(nextVal(), 0, 3); }
        else if (arg == "--props-panel") { o.propsPanel = parsePositiveInt(nextVal(), 0, 4); }
        else if (arg == "--prop-events") { o.propEvents = nextVal(); }
        else if (arg == "--advance") { o.advanceSec = std::stof(nextVal()); }
        else throw std::runtime_error("Unknown option: " + arg);
    }
    return o;
}

} // namespace render
