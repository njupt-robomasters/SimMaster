#include "renderer.hpp"
#include "scene.hpp"
#include "metal_shader.hpp"
#include <stdexcept>

namespace render::metal {
namespace {
std::string detail(NSError *error) {
    return error ? error.localizedDescription.UTF8String : "Metal resource unavailable";
}
void validate(id<MTLCommandBuffer> command) {
    if (command.status != MTLCommandBufferStatusCompleted)
        throw std::runtime_error("Metal command failed: " + detail(command.error));
}

id<MTLTexture> texture(id<MTLDevice> device, MTLPixelFormat format, unsigned w, unsigned h, unsigned samples = 1) {
    auto t = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:format width:w height:h mipmapped:NO];
    t.storageMode = MTLStorageModePrivate;
    t.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
    if (samples > 1) {
        t.textureType = MTLTextureType2DMultisample;
        t.sampleCount = samples;
        t.usage = MTLTextureUsageRenderTarget;
    }
    auto result = [device newTextureWithDescriptor:t];
    if (!result) throw std::runtime_error("Metal attachment allocation failed");
    return result;
}

id<MTLLibrary> library(id<MTLDevice> device, bool rays) {
    NSError *error = nil;
    auto opts = [MTLCompileOptions new];
    opts.preprocessorMacros = @{@"RENDER_METAL_RAY": @(rays ? 1 : 0)};
    auto src = [NSString stringWithUTF8String:metalShaderSource];
    auto lib = [device newLibraryWithSource:src options:opts error:&error];
    if (!lib) throw std::runtime_error("Metal shader: " + detail(error));
    return lib;
}

id<MTLRenderPipelineState> pipeline(id<MTLDevice> device, id<MTLLibrary> lib, NSString *vs, NSString *ps,
                                    MTLPixelFormat format, unsigned samples, bool depth) {
    NSError *error = nil;
    auto desc = [MTLRenderPipelineDescriptor new];
    desc.label = vs;
    desc.vertexFunction = [lib newFunctionWithName:vs];
    if (ps) desc.fragmentFunction = [lib newFunctionWithName:ps];
    desc.rasterSampleCount = samples;
    desc.colorAttachments[0].pixelFormat = format;
    if ([ps isEqualToString:@"projectileColor"] || [ps isEqualToString:@"crystal"]) {
        auto blend = desc.colorAttachments[0];
        blend.blendingEnabled = YES;
        blend.sourceRGBBlendFactor = MTLBlendFactorSourceAlpha;
        blend.destinationRGBBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
    }
    if (depth) desc.depthAttachmentPixelFormat = MTLPixelFormatDepth32Float;
    auto result = [device newRenderPipelineStateWithDescriptor:desc error:&error];
    if (!result) throw std::runtime_error("Metal pipeline: " + detail(error));
    return result;
}

struct Targets {
    static constexpr auto hdr = MTLPixelFormatRGBA16Float;
    static constexpr auto output = MTLPixelFormatBGRA8Unorm_sRGB;
    id<MTLTexture> color, resolved, depth, bgra;
    unsigned row = 0, samples = 1;

    struct Slot {
        id<MTLCommandBuffer> command;
        id<MTLBuffer> buffer;
        PendingFrame pending;

        void drain(unsigned row, bool wait) {
            if (!command) return;
            if (wait) [command waitUntilCompleted];
            if (command.status < MTLCommandBufferStatusCompleted) return;
            id<MTLCommandBuffer> completed = command;
            command = nil;
            validate(completed);
            pending.complete(static_cast<const uint8_t *>(buffer.contents), row);
        }
    };
    std::array<Slot, 2> slots;
    unsigned current = 0;

    void drain(bool wait) {
        slots[current].drain(row, wait);
        if (!slots[current].command) slots[1 - current].drain(row, wait);
    }

    bool hasInFlight() const {
        return slots[0].command != nil || slots[1].command != nil;
    }

    void releaseAll() {
        drain(true);
        color = nil;
        resolved = nil;
        depth = nil;
        bgra = nil;
        for (auto &slot : slots) {
            slot.command = nil;
            slot.buffer = nil;
            slot.pending = {};
        }
        row = 0;
        samples = 1;
        current = 0;
    }

    void ensure(id<MTLDevice> device, unsigned width, unsigned height, unsigned msaa) {
        if (bgra && bgra.width == width && bgra.height == height && samples == msaa) return;
        drain(true);
        samples = msaa;
        bgra = texture(device, output, width, height);
        resolved = texture(device, hdr, width, height);
        color = samples == 1 ? resolved : texture(device, hdr, width, height, samples);
        depth = texture(device, MTLPixelFormatDepth32Float, width, height, samples);
        row = (width * 4u + 255u) & ~255u;
        for (auto &slot : slots) {
            slot.buffer = [device newBufferWithLength:row * height options:MTLResourceStorageModeShared];
            if (!slot.buffer) throw std::runtime_error("Cannot allocate Metal readback buffer");
        }
    }

    unsigned encodeReadback(id<MTLCommandBuffer> command, const Surface &surface) {
        const unsigned idx = current;
        auto &slot = slots[idx];
        slot.drain(row, true);
        auto copy = [command blitCommandEncoder];
        [copy copyFromTexture:bgra sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0, 0, 0)
                   sourceSize:MTLSizeMake(surface.width, surface.height, 1) toBuffer:slot.buffer
            destinationOffset:0 destinationBytesPerRow:row destinationBytesPerImage:row * surface.height];
        [copy endEncoding];
        return idx;
    }

    void commitReadback(unsigned idx, id<MTLCommandBuffer> command, const Surface &surface, uint64_t stamp) {
        auto &slot = slots[idx];
        slot.command = command;
        slot.pending = {surface.sink, stamp};
        current = 1 - idx;
    }
};

struct Pipelines {
    id<MTLRenderPipelineState> solid, rays, shot, glass;
};

class MetalRenderer final : public IHostedRenderer {
    NSArray<id<MTLDevice>> *devices = MTLCopyAllDevices();
    Assets assets;
    Notice notify;
    SessionSettings settings;
    id<MTLDepthStencilState> depthState, translucent;
    std::array<Projectiles, 4> projectiles;
    id<MTLLibrary> rasterLib, rayLib;
    id<MTLAccelerationStructure> bvh;
    id<MTLRenderPipelineState> grading, shadow;
    id<MTLTexture> shadowMap;
    std::map<unsigned, Pipelines> pipelines;
    Targets primary, sensor;
    SceneScratch scratch;
    bool canTrace = false;

    void fallback(const std::string &reason) {
        canTrace = false;
        bvh = nil;
        logMsg(LogLevel::Warn, "Metal ray tracing disabled: ", reason);
        notify("render.rayFallback", rayFallback(reason));
    }

    void buildBvh() {
        if (!assets.field.vertices || bvh || !canTrace || settings.primary.rt < 2) return;
        try {
            notify("load.progress", json::Object{{"stage","accel"},{"progress",.83}});
            const auto &model = assets.field;
            auto geo = [MTLAccelerationStructureTriangleGeometryDescriptor descriptor];
            geo.vertexBuffer = model.vertices;
            geo.vertexStride = sizeof(Vertex);
            geo.indexBuffer = model.indices;
            geo.indexType = MTLIndexTypeUInt32;
            geo.triangleCount = model.traceCount;
            geo.opaque = YES;
            auto desc = [MTLPrimitiveAccelerationStructureDescriptor descriptor];
            desc.geometryDescriptors = @[geo];
            const auto sizes = [assets.device accelerationStructureSizesWithDescriptor:desc];
            bvh = [assets.device newAccelerationStructureWithSize:sizes.accelerationStructureSize];
            auto scratch = [assets.device newBufferWithLength:sizes.buildScratchBufferSize options:MTLResourceStorageModePrivate];
            if (!scratch || !bvh) throw std::runtime_error("Metal BVH allocation failed");
            auto command = [assets.queue commandBuffer];
            auto encoder = [command accelerationStructureCommandEncoder];
            [encoder buildAccelerationStructure:bvh descriptor:desc scratchBuffer:scratch scratchBufferOffset:0];
            [encoder endEncoding];
            [command commit];
            [command waitUntilCompleted];
            validate(command);
        } catch (const std::exception &error) { fallback(error.what()); }
    }

    Pipelines &getPasses(unsigned samples) {
        Pipelines &passes = pipelines[samples];
        auto dev = assets.device;
        if (!passes.solid) {
            passes.solid = pipeline(dev,rasterLib,@"geometry",@"shade",Targets::hdr,samples,true);
            passes.shot = pipeline(dev,rasterLib,@"projectile",@"projectileColor",Targets::hdr,samples,true);
            passes.glass = pipeline(dev,rasterLib,@"geometry",@"crystal",Targets::hdr,samples,true);
        }
        if (!passes.rays && settings.primary.rt >= 2 && canTrace) {
            try {
                if (!rayLib) rayLib = library(dev,true);
                passes.rays = pipeline(dev,rayLib,@"geometry",@"shade",Targets::hdr,samples,true);
            } catch (const std::exception &error) { fallback(error.what()); }
        }
        return passes;
    }

    void shadows(id<MTLCommandBuffer> command, const FrameState &frame) {
        auto desc = [MTLRenderPassDescriptor renderPassDescriptor];
        desc.depthAttachment.texture = shadowMap;
        desc.depthAttachment.clearDepth = 0;
        desc.depthAttachment.loadAction = MTLLoadActionClear;
        desc.depthAttachment.storeAction = MTLStoreActionStore;
        auto encoder = [command renderCommandEncoderWithDescriptor:desc];
        [encoder setRenderPipelineState:shadow];
        [encoder setDepthStencilState:depthState];
        Constants constants{};
        constants.arenaCenter = {assets.arenaCenterX, assets.arenaCenterZ, assets.arenaHalfW, assets.arenaHalfD};
        [encoder setVertexBytes:&constants length:sizeof(constants) atIndex:1];
        if (settings.primary.quality.shadow) encodeScene(encoder, assets, frame, scratch, nullptr);
        [encoder endEncoding];
    }

    unsigned renderView(id<MTLCommandBuffer> command, const FrameState &frame, const Surface &out, bool aux, Projectiles &shots) {
        auto &targets = aux ? sensor : primary;
        const bool industrial = aux || (settings.preview && frame.sensor);
        const auto &cfg = aux ? settings.sensor : settings.primary;
        const auto &usbCam = frame.usbSensor ? frame.usbSensor : frame.sensor;
        const auto &camera = aux ? *usbCam : (industrial ? *frame.sensor : frame.main);
        const auto constants = cameraConstants(camera, cfg, out, industrial, assets.venue.vertices != nil, assets);
        unsigned samples = cfg.quality.samples;
        if (![assets.device supportsTextureSampleCount:samples]) samples = 1;
        targets.ensure(assets.device, out.width, out.height, samples);
        const auto &passes = getPasses(samples);
        auto d = [MTLRenderPassDescriptor renderPassDescriptor];
        auto attachment = d.colorAttachments[0];
        attachment.texture = targets.color;
        attachment.loadAction = MTLLoadActionClear;
        attachment.storeAction = samples == 1 ? MTLStoreActionStore : MTLStoreActionMultisampleResolve;
        if (samples > 1) attachment.resolveTexture = targets.resolved;
        attachment.clearColor = MTLClearColorMake(.002, .003, .005, 1);
        d.depthAttachment.texture = targets.depth;
        d.depthAttachment.loadAction = MTLLoadActionClear;
        d.depthAttachment.clearDepth = 0;
        d.depthAttachment.storeAction = MTLStoreActionDontCare;
        auto e = [command renderCommandEncoderWithDescriptor:d];
        const bool rays = cfg.rt >= 2 && bvh && passes.rays;
        [e setRenderPipelineState:rays ? passes.rays : passes.solid];
        [e setDepthStencilState:depthState];
        [e setVertexBytes:&constants length:sizeof(constants) atIndex:1];
        [e setFragmentBytes:&constants length:sizeof(constants) atIndex:1];
        [e setFragmentTexture:shadowMap atIndex:2];
        if (rays) [e setFragmentAccelerationStructure:bvh atBufferIndex:3];
        encodeScene(e, assets, frame, scratch, &camera.view, passes.glass, translucent);
        [e setDepthStencilState:depthState];
        [e setRenderPipelineState:passes.shot];
        shots.draw(e, frame, translucent);
        [e endEncoding];

        auto post = [MTLRenderPassDescriptor renderPassDescriptor];
        post.colorAttachments[0].texture = targets.bgra;
        post.colorAttachments[0].loadAction = MTLLoadActionDontCare;
        post.colorAttachments[0].storeAction = MTLStoreActionStore;
        auto grade = [command renderCommandEncoderWithDescriptor:post];
        [grade setRenderPipelineState:grading];
        [grade setFragmentTexture:targets.resolved atIndex:0];
        [grade setFragmentBytes:&constants length:sizeof(constants) atIndex:1];
        [grade drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:3];
        [grade endEncoding];
        return targets.encodeReadback(command, out);
    }

  public:
    RenderCapabilities capabilities() const override { return {false, canTrace}; }
    const char *backend() const override { return "Metal"; }

    std::vector<Adapter> adapters() const override {
        @autoreleasepool {
            std::vector<Adapter> result;
            for (id<MTLDevice> dev in devices) {
                const bool hardwareRt = dev.supportsRaytracing && dev.supportsRaytracingFromRender &&
                                        [dev supportsFamily:MTLGPUFamilyApple9];
                result.push_back({"metal:" + std::to_string(dev.registryID), dev.name.UTF8String,
                    dev.hasUnifiedMemory ? "integrated" : "discrete", 0x106b, 0,
                    dev.recommendedMaxWorkingSetSize >> 20, hardwareRt, bool(dev.hasUnifiedMemory)});
            }
            return result;
        }
    }

    void start(size_t index, const Notice &n) override {
        @autoreleasepool {
            notify = n;
            assets.device = devices[index];
            assets.queue = [assets.device newCommandQueue];
            if (!assets.queue) throw std::runtime_error("No Metal command queue available");
            canTrace = adapters()[index].hardwareRt;
            const auto os = NSProcessInfo.processInfo.operatingSystemVersionString;
            logger().setGraphicsInfo(assets.device.name.UTF8String, std::string("Metal / macOS ") + os.UTF8String);
            notify("load.progress", json::Object{{"stage", "shaders"}, {"progress", .02}, {"current", 0}, {"total", 2}});
            rasterLib = library(assets.device, false);
            auto ds = [MTLDepthStencilDescriptor new];
            ds.depthCompareFunction = MTLCompareFunctionGreater;
            ds.depthWriteEnabled = YES;
            depthState = [assets.device newDepthStencilStateWithDescriptor:ds];
            ds.depthWriteEnabled = NO;
            translucent = [assets.device newDepthStencilStateWithDescriptor:ds];
            shadow = pipeline(assets.device, rasterLib, @"shadow", nil, MTLPixelFormatInvalid, 1, true);
            notify("load.progress", json::Object{{"stage", "shaders"}, {"progress", .04}, {"current", 1}, {"total", 2}});
            grading = pipeline(assets.device, rasterLib, @"fullscreen", @"grade", Targets::output, 1, false);
            notify("load.progress", json::Object{{"stage", "shaders"}, {"progress", .06}, {"current", 2}, {"total", 2}});
        }
    }

    void configure(const SessionSettings &s) override {
        @autoreleasepool {
            settings = s;
            const unsigned resolution = settings.primary.quality.shadow == 2 ? 2048 : settings.primary.quality.shadow ? 1024 : 1;
            if (!shadowMap || shadowMap.width != resolution)
                shadowMap = texture(assets.device, MTLPixelFormatDepth32Float, resolution, resolution);
            const auto samples = s.primary.quality.samples;
            getPasses([assets.device supportsTextureSampleCount:samples] ? samples : 1);
            if (!settings.sensorFps && sensor.bgra) sensor.releaseAll();
            buildBvh();
        }
    }

    void load(const std::filesystem::path &arena) override {
        @autoreleasepool {
            finish();
            bvh = nil;
            assets.load(arena);
            buildBvh();
        }
    }
    bool ensureRobot(const std::string &profile) override {
        @autoreleasepool { return assets.robot(profile) != nullptr; }
    }
    bool viewportInFlight() const override { return primary.slots[1 - primary.current].command != nil; }
    bool hasInFlight() const override { return primary.hasInFlight() || sensor.hasInFlight(); }
    platform::SystemLoad loadSample() override {
        platform::SystemLoad load{};
        if (assets.device) {
            load.vramUsedMb = std::round((double([assets.device currentAllocatedSize]) / (1024.0 * 1024.0)) * 10.0) / 10.0;
        }
        return load;
    }
    void draw(const FrameState &frame, const Surface &main, const Surface &aux) override {
        @autoreleasepool {
            const bool wantAux = aux.sink && (frame.usbSensor || frame.sensor);
            if (!main.sink && !wantAux) return;
            assets.selectVenue(settings.primary.venueId);
            auto &target = main.sink ? primary : sensor;
            target.slots[target.current].drain(target.row, true);
            auto &shots = projectiles[(main.sink ? 0 : 2) + target.current];
            shots.prepare(assets.device, frame);
            prepareSceneScratch(assets, frame, scratch);
            auto command = [assets.queue commandBuffer];
            shadows(command, frame);
            unsigned mainSlot = 0, auxSlot = 0;
            if (main.sink) mainSlot = renderView(command, frame, main, false, shots);
            if (wantAux) auxSlot = renderView(command, frame, aux, true, shots);
            [command commit];
            // Attach command buffers to slots only after commit so a throw during encoding never deadlocks drain().
            if (main.sink) primary.commitReadback(mainSlot, command, main, frame.stamp());
            if (wantAux) sensor.commitReadback(auxSlot, command, aux, frame.sensorSampleNs);
        }
    }
    void poll() override {
        @autoreleasepool {
            primary.drain(false);
            sensor.drain(false);
        }
    }
    void finish() override {
        @autoreleasepool {
            primary.drain(true);
            sensor.drain(true);
        }
    }
};
} // namespace
std::unique_ptr<IHostedRenderer> createRenderer() { return std::make_unique<MetalRenderer>(); }
} // namespace render::metal
