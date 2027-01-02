#pragma once
#include "cli.hpp"
#include "payload.hpp"
#include "transport.hpp"
#include <functional>

namespace render {

struct Surface {
    unsigned width = 0, height = 0;
    std::shared_ptr<IFrameTransport> sink;
};

struct Adapter {
    std::string id, name, type;
    uint32_t vendorId = 0, deviceId = 0;
    uint64_t vramMb = 0;
    bool hardwareRt = false, unifiedMemory = false;
    json::Value detail(unsigned index) const;
};

using Notice = std::function<void(const std::string &, const json::Value &)>;

inline json::Object rayFallback(const std::string &reason, bool hardwareRt = false) {
    return {{"reason", reason}, {"rayTracing", "off"}, {"hwRtCapable", hardwareRt}};
}

class IHostedRenderer {
  public:
    virtual ~IHostedRenderer() = default;
    virtual const char *backend() const = 0;
    virtual std::vector<Adapter> adapters() const = 0;
    virtual RenderCapabilities capabilities() const = 0;
    virtual void start(size_t adapter, const Notice &notify) = 0;
    virtual void configure(const SessionSettings &settings) = 0;
    virtual void load(const std::filesystem::path &arena) = 0;
    virtual bool ensureRobot(const std::string &profile) = 0;
    virtual bool viewportInFlight() const = 0;
    virtual bool hasInFlight() const { return viewportInFlight(); }
    virtual void draw(const FrameState &frame, const Surface &main, const Surface &sensor) = 0;
    virtual platform::SystemLoad loadSample() { return {}; }
    virtual void poll() = 0;
    virtual void finish() = 0;
};

json::Array describe(const std::vector<Adapter> &adapters);
int serve(const CliArgs &cli, const std::filesystem::path &assetsRoot, IHostedRenderer &renderer);
} // namespace render
