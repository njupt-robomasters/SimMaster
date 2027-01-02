#import <Foundation/Foundation.h>
#include "metal/renderer.hpp"
#include "png_writer.hpp"
#include "options.hpp"
#include <iostream>

namespace render {
namespace fs = std::filesystem;
namespace {
class Capture final : public IFrameTransport {
    const CliArgs &cli;
  public:
    explicit Capture(const CliArgs &args) : cli(args) {}
    void publish(const uint8_t *pixels, unsigned stride, uint64_t) override {
        if (!cli.capturePath.empty()) {
            if (cli.capturePath.has_parent_path()) fs::create_directories(cli.capturePath.parent_path());
            writePngRgb24(cli.capturePath, cli.width, cli.height, pixels, stride, true);
        }
    }
    json::Value descriptor() const override { return {}; }
};

int headless(const CliArgs &cli, const fs::path &root, IHostedRenderer &driver) {
    const auto adapters = driver.adapters();
    if (adapters.empty()) throw std::runtime_error("No Metal device");
    const auto it = std::find_if(adapters.begin(),adapters.end(),[&](const auto &d) { return d.id == cli.adapter; });
    if (cli.adapter != "auto" && it == adapters.end()) throw std::runtime_error("Metal device not available");
    const auto index = it == adapters.end() ? size_t(0) : size_t(it - adapters.begin());
    driver.start(index, [](const std::string &method, const json::Value &message) {
        logMsg(LogLevel::Info, method, " ", json::stringify(message));
    });
    SessionSettings settings;
    auto &p = settings.primary;
    p.quality = Quality::preset(cli.tier);
    if (!cli.venueId.empty()) p.venueId = cli.venueId;
    p.requestedRt = cli.rt < 0 ? 2 : cli.rt;
    p.apply(driver.capabilities());
    driver.configure(settings);
    driver.load(cli.assetPath.empty() ? root / "arenas" / cli.arenaId / "field.glb" : cli.assetPath);
    FrameState frame;
    frame.epoch = frame.cameraSeq = 1;
    auto &c = frame.main;
    c.view.eye = {0,13.f,14.f};
    c.view.forward = {0,-.669f,-.7433f};
    c.view.up = {0,.7433f,-.669f};
    c.view.right = {1,0,0};
    c.fov = 55.f;
    driver.draw(frame,{cli.width,cli.height,std::make_shared<Capture>(cli)},{});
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
            if (args.hostPort) return serve(args,assets,*driver);
            if (!args.headless && args.capturePath.empty()) {
                std::cerr << "Metal supports --host-port, --headless and --capture <file.png>.\n";
                return 2;
            }
            return headless(args,assets,*driver);
        } catch (const std::exception &error) {
            std::cerr << "[FATAL] " << error.what() << '\n';
            return 1;
        }
    }
}
