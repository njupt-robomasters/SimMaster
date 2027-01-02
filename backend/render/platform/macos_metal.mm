#import <Foundation/Foundation.h>
#include "arena_coordinate_frame.hpp"
#include "metal/renderer.hpp"
#include "png_writer.hpp"
#include "options.hpp"
#include <algorithm>
#include <iostream>

namespace render {
namespace fs = std::filesystem;
namespace {
class Capture final : public IFrameTransport {
    const fs::path &path;
    unsigned width, height;
  public:
    Capture(const fs::path &outPath, unsigned w, unsigned h) : path(outPath), width(w), height(h) {}
    void publish(const uint8_t *pixels, unsigned stride, uint64_t) override {
        if (!path.empty()) {
            if (path.has_parent_path()) fs::create_directories(path.parent_path());
            writePngRgb24(path, width, height, pixels, stride, true);
        }
    }
    json::Value descriptor() const override { return {}; }
};

int headless(const CliArgs &cli, const fs::path &root, IHostedRenderer &driver) {
    const auto adapters = driver.adapters();
    if (adapters.empty()) throw std::runtime_error("No Metal device");
    const auto it = std::find_if(adapters.begin(), adapters.end(), [&](const auto &d) { return d.id == cli.adapter; });
    if (cli.adapter != "auto" && it == adapters.end()) throw std::runtime_error("Metal device not available");
    const auto index = it == adapters.end() ? size_t(0) : size_t(it - adapters.begin());
    driver.start(index, [](const std::string &method, const json::Value &message) {
        logMsg(LogLevel::Info, method, " ", json::stringify(message));
    });
    SessionSettings settings;
    auto &p = settings.primary;
    p.quality = Quality::preset(cli.tier);
    p.venueId = cli.venueId;
    p.requestedRt = cli.rt < 0 ? 2 : cli.rt;
    p.apply(driver.capabilities());
    driver.configure(settings);
    driver.load(cli.assetPath.empty() ? root / "arenas" / cli.arenaId / "field.glb" : cli.assetPath);
    const unsigned width = std::clamp(cli.width, 64u, 7680u);
    const unsigned height = std::clamp(cli.height, 64u, 4320u);
    FrameState frame;
    frame.epoch = frame.cameraSeq = 1;
    const auto af = sm::coords::getArenaCoordinateFrame(cli.arenaId);
    auto &c = frame.main;
    c.view.eye = {af.centerYUp[0], 13.f, af.centerYUp[2] + 14.f};
    c.view.forward = {0, -.669f, -.7433f};
    c.view.up = {0, .7433f, -.669f};
    c.view.right = {1, 0, 0};
    c.fov = 55.f;
    driver.draw(frame, {width, height, std::make_shared<Capture>(cli.capturePath, width, height)}, {});
    driver.finish();
    return 0;
}
} // namespace
} // namespace render

int main(int argc, char **argv) {
    using namespace render;
    @autoreleasepool {
        try {
            auto args = parseArgs(platform::commandLine(argc, argv));
            auto driver = metal::createRenderer();
            if (args.listAdapters) {
                std::cout << json::stringify(describe(driver->adapters())) << std::endl;
                return 0;
            }
            const auto dir = platform::executablePath().parent_path();
            const auto assets = args.assetsDir.empty() ? findAssetsRoot(dir) : args.assetsDir;
            const auto maxMb = args.logMaxMb >= 0 ? args.logMaxMb : 10;
            logger().configure(args.logDir.empty() ? dir / "logs" : args.logDir, args.logLevel,
                               uint64_t(maxMb) * 1024u * 1024u, RollingLogger::kDefaultMaxFileBytes,
                               args.logRetentionDays >= 0 ? args.logRetentionDays : 7);
            platform::installCrashHandler();
            int code = 0;
            if (args.hostPort) code = serve(args, assets, *driver);
            else if (!args.headless && args.capturePath.empty()) {
                std::cerr << "Metal supports --host-port, --headless and --capture <file.png>.\n";
                code = 2;
            } else {
                const auto config = readHostSettingsReadOnly(args.configDir, dir);
                args.venueId = standaloneVenue(args.venueId, config.renderSettings);
                code = headless(args, assets, *driver);
            }
            logger().shutdown();
            return code;
        } catch (const std::exception &error) {
            logMsg(LogLevel::Error, "[FATAL] ", error.what());
            std::cerr << "[FATAL] " << error.what() << '\n';
            logger().shutdown();
            return 1;
        }
    }
}
