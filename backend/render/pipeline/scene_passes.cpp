#include "scene_internal.hpp"
#include "shader.hpp"
#include "platform/platform.hpp"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <cstdlib>
#include <stdexcept>

using namespace Diligent;
using namespace render::scene_detail;

namespace {
std::string pipelineFailure(IRenderDevice *device, const std::string &entry, const char *compiler) {
    return "Pipeline creation failed: shader=" + entry + " compiler=" + compiler +
           " gpu=" + device->GetAdapterInfo().Description + " driver=" + render::platform::driverVersion(device) +
           " " + render::platform::describeDeviceRemovedReason(device);
}
} // namespace

TEXTURE_FORMAT Scene::Impl::activeSurfaceFormat() const {
    return !quality.pbr ? colorFormat : (quality.samples == 1 ? TEX_FORMAT_RGBA16_FLOAT : forwardFormat);
}

unsigned Scene::Impl::desiredShadowSize(int shadowQuality) const {
    if (shadowQuality >= 2 && dev->GetAdapterInfo().Type != ADAPTER_TYPE_INTEGRATED && keepHeavyArenaCached)
        return 4096u;
    return 2048u;
}

std::pair<unsigned, unsigned> Scene::Impl::desiredInternalSize(unsigned ow, unsigned oh) const {
    constexpr uint64_t budget = 1920ull * 1080ull;
    const uint64_t pixels = static_cast<uint64_t>(ow) * oh;
    if (pixels <= budget) return {ow, oh};
    const double scale = std::sqrt(static_cast<double>(budget) / static_cast<double>(pixels));
    const unsigned iw = std::clamp(static_cast<unsigned>(std::lround(ow * scale)) & ~1u, 64u, ow);
    const unsigned ih = std::clamp(static_cast<unsigned>(std::lround(oh * scale)) & ~1u, 64u, oh);
    return {iw, ih};
}

std::pair<unsigned, unsigned> Scene::Impl::desiredRtSize(unsigned w, unsigned h, int mode) const {
    if (fullResRt || w < 64u || h < 64u) return {w, h};
    if (mode >= 3) {
        // Full RT: 50% pixel area (~0.707x linear) preserves crisp specular reflections with 2x trace speedup.
        const unsigned rw = std::clamp(static_cast<unsigned>(std::lround(w * 0.70710678)) & ~1u, 32u, w);
        const unsigned rh = std::clamp(static_cast<unsigned>(std::lround(h * 0.70710678)) & ~1u, 32u, h);
        return {rw, rh};
    }
    // Balanced RT: half-res (25% pixel area) with full-res MSAA geometry & 2x2 plane-distance bilateral upsample.
    return {std::max(1u, (w + 1u) / 2u), std::max(1u, (h + 1u) / 2u)};
}

RefCntAutoPtr<ITexture> Scene::Impl::texture(const char *name, unsigned w, unsigned h, TEXTURE_FORMAT fmt,
                                             BIND_FLAGS flags, unsigned samples) {
    TextureDesc d{};
    d.Name = name;
    d.Type = RESOURCE_DIM_TEX_2D;
    d.Width = w;
    d.Height = h;
    d.Format = fmt;
    d.SampleCount = samples;
    d.BindFlags = flags;
    RefCntAutoPtr<ITexture> result;
    dev->CreateTexture(d, nullptr, &result);
    if (!result) throw std::runtime_error(std::string("Failed to allocate ") + name);
    if (flags & BIND_RENDER_TARGET) {
        auto target = result->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET);
        const float value = std::strcmp(name, "Exposure meter") == 0 ? 1.f : 0.f;
        const float initial[] = {value, value, value, value};
        ctx->SetRenderTargets(1, &target, nullptr, kTransition);
        ctx->ClearRenderTarget(target, initial, kTransition);
        ctx->SetRenderTargets(0, nullptr, nullptr, kTransition);
    } else if (flags & BIND_DEPTH_STENCIL) {
        auto target = result->GetDefaultView(TEXTURE_VIEW_DEPTH_STENCIL);
        const bool isShadowDepth = std::strcmp(name, "Light depth") == 0 || std::strcmp(name, "Fixed caster depth") == 0;
        ctx->SetRenderTargets(0, nullptr, target, kTransition);
        ctx->ClearDepthStencil(target, CLEAR_DEPTH_FLAG, isShadowDepth ? 1.f : 0.f, 0, kTransition);
        ctx->SetRenderTargets(0, nullptr, nullptr, kTransition);
    }
    return result;
}

RefCntAutoPtr<IShader> Scene::Impl::shader(SHADER_TYPE stage, const char *entry) {
    std::string key(entry);
    if (key == "ResolvePS") key += std::to_string(quality.samples);
    if (auto found = shaders.find(key); found != shaders.end()) return found->second;
    ShaderCreateInfo ci{};
    ci.Desc.Name = entry;
    ci.Desc.ShaderType = stage;
    ci.EntryPoint = entry;
    ci.SourceLanguage = SHADER_SOURCE_LANGUAGE_HLSL;
    if (dev->GetDeviceInfo().Features.AsyncShaderCompilation == DEVICE_FEATURE_STATE_ENABLED)
        ci.CompileFlags = SHADER_COMPILE_FLAG_ASYNCHRONOUS;
    std::string source;
    if (stage == SHADER_TYPE_COMPUTE) {
        ci.Source = render::shaders::source(entry);
        ci.ShaderCompiler = SHADER_COMPILER_DXC;
        ci.HLSLVersion = {6, 5};
    } else {
        ci.Desc.UseCombinedTextureSamplers = True;
        const auto &device = dev->GetDeviceInfo();
        if (device.Type == RENDER_DEVICE_TYPE_D3D12 && device.MaxShaderVersion.HLSL.Major >= 6) {
            ci.ShaderCompiler = SHADER_COMPILER_DXC;
            ci.HLSLVersion = {6, 0};
        }
        const bool integrated = dev->GetAdapterInfo().Type == ADAPTER_TYPE_INTEGRATED;
        source = integrated ? "static const bool integratedGpu = true;\n" : "static const bool integratedGpu = false;\n";
        source += "#define RESOLVE_COUNT " + std::to_string(std::max(2u, quality.samples)) + "\n";
        source += render::shaders::source(entry);
        ci.Source = source.c_str();
    }
    RefCntAutoPtr<IShader> result;
    if (shaderCache) {
        shaderCache->createOrLoadShader(dev, ci, "scene_" + key, result);
    } else {
        dev->CreateShader(ci, &result);
    }
    if (!result) throw std::runtime_error(std::string("Shader compilation failed: ") + entry);
    shaders.emplace(key, result);
    return result;
}

// Schedule the full batch before waiting. Device/context uploads, PSOs, progress
// callbacks and the on-disk cache stay serialized on the render thread.
void Scene::Impl::compileShaderBatch(const std::vector<std::pair<SHADER_TYPE, const char *>> &entries,
                                     int basePercent, int spanPercent) {
    const int total = static_cast<int>(entries.size());
    for (const auto &[stage, entry] : entries) shader(stage, entry);
    int completed = 0;
    for (const auto &[stage, entry] : entries) {
        if (shader(stage, entry)->GetStatus(true) != SHADER_STATUS_READY)
            throw std::runtime_error(std::string("Shader compilation failed: ") + entry);
        ++completed;
        reportStartupProgress("shaders", "splash.CompilingShadersAndLighting",
                              basePercent + spanPercent * completed / total, completed, total);
    }
}

Scene::Impl::Pass Scene::Impl::make(const char *vsName, const char *psName, const TEXTURE_FORMAT *fmt, unsigned count,
                                    bool depth, bool mesh, bool blend, unsigned samples, bool depthEqual,
                                    bool alphaToCoverage) {
    const std::string passName = psName ? psName : vsName;
    const bool tiled = passName == "GeometryPS" || passName == "GeometryRtPS" || passName == "StudioPS" ||
                       passName == "TransparentPS" || passName == "ForwardPS" ||
                       passName == "CutoutDepthPS";
    auto key = std::make_tuple(passName, passName == "ResolvePS" ? quality.samples : samples,
                               tiled ? quality.filter : 0u, count ? int(*fmt) : 0, depthEqual, alphaToCoverage);
    if (auto found = pipelines.find(key); found != pipelines.end()) return {found->second, {}};
    auto vs = shader(SHADER_TYPE_VERTEX, vsName);
    RefCntAutoPtr<IShader> ps;
    if (psName) ps = shader(SHADER_TYPE_PIXEL, psName);
    if (vs->GetStatus(true) != SHADER_STATUS_READY || (ps && ps->GetStatus(true) != SHADER_STATUS_READY))
        throw std::runtime_error("Shader compilation failed for pass " + passName);
    const std::string psoUniqueName = passName + "_s" + std::to_string(samples) +
                                      "_f" + std::to_string(tiled ? quality.filter : 0u) +
                                      "_r" + std::to_string(count ? int(*fmt) : 0) +
                                      (depthEqual ? "_deq" : "") +
                                      (alphaToCoverage ? "_a2c" : "");
    GraphicsPipelineStateCreateInfo ci{};
    ci.PSODesc.Name = psoUniqueName.c_str();
    ci.pPSOCache = shaderCache ? shaderCache->psoCache() : nullptr;
    ci.pVS = vs;
    ci.pPS = ps;
    auto &g = ci.GraphicsPipeline;
    g.SmplDesc.Count = samples;
    g.NumRenderTargets = static_cast<Uint8>(count);
    if (count) std::copy_n(fmt, count, g.RTVFormats);
    g.PrimitiveTopology = PRIMITIVE_TOPOLOGY_TRIANGLE_LIST;
    const bool isShadow = std::string(vsName) == "ShadowVS";
    g.DepthStencilDesc.DepthEnable = depth;
    g.DepthStencilDesc.DepthWriteEnable = depth && !blend && !depthEqual;
    if (depth)
        g.DepthStencilDesc.DepthFunc = isShadow   ? COMPARISON_FUNC_LESS
                                     : depthEqual ? COMPARISON_FUNC_EQUAL
                                                  : COMPARISON_FUNC_GREATER_EQUAL;
    if (alphaToCoverage && samples > 1) {
        g.BlendDesc.AlphaToCoverageEnable = True;
    }
    if (blend) {
        auto &rtBlend = g.BlendDesc.RenderTargets[0];
        rtBlend.BlendEnable = True;
        rtBlend.SrcBlend = BLEND_FACTOR_SRC_ALPHA;
        rtBlend.DestBlend = BLEND_FACTOR_INV_SRC_ALPHA;
        rtBlend.RenderTargetWriteMask = COLOR_MASK_RGB;
    } else if (passName == "GeometryRtPS") {
        // TraceCS only reads Albedo.a (metalness) and Glow.w (court reflection flag).
        g.BlendDesc.IndependentBlendEnable = True;
        g.BlendDesc.RenderTargets[0].RenderTargetWriteMask = COLOR_MASK_ALPHA;
        g.BlendDesc.RenderTargets[4].RenderTargetWriteMask = COLOR_MASK_ALPHA;
    }
    g.DSVFormat = depth ? TEX_FORMAT_D32_FLOAT : TEX_FORMAT_UNKNOWN;
    // Field walls, machined panels and the baked ramp closures include
    // single-sided surfaces with mixed winding, including valid back faces.
    g.RasterizerDesc.CullMode = CULL_MODE_NONE;
    if (isShadow) {
        g.RasterizerDesc.DepthBias = 1;
        g.RasterizerDesc.SlopeScaledDepthBias = 1.0f;
    }
    LayoutElement layout[] = {
        {0, 0, 3, VT_FLOAT32, False},
        {1, 0, 3, VT_FLOAT32, False},
        {2, 0, 2, VT_FLOAT32, False},
        {3, 1, 1, VT_UINT32, False, INPUT_ELEMENT_FREQUENCY_PER_INSTANCE, 1},
        {4, 1, 4, VT_FLOAT32, False, INPUT_ELEMENT_FREQUENCY_PER_INSTANCE, 1},
        {5, 1, 4, VT_FLOAT32, False, INPUT_ELEMENT_FREQUENCY_PER_INSTANCE, 1},
        {6, 1, 4, VT_FLOAT32, False, INPUT_ELEMENT_FREQUENCY_PER_INSTANCE, 1}};
    if (mesh) g.InputLayout = {layout, passName == "MirrorPS" ? 7u : 4u};
    auto &res = ci.PSODesc.ResourceLayout;
    res.DefaultVariableType = SHADER_RESOURCE_VARIABLE_TYPE_MUTABLE;
    SamplerDesc tile{};
    tile.AddressU = tile.AddressV = tile.AddressW = TEXTURE_ADDRESS_WRAP;
    const auto af = quality.filter;
    if (af > 1) {
        tile.MinFilter = tile.MagFilter = tile.MipFilter = FILTER_TYPE_ANISOTROPIC;
        tile.MaxAnisotropy = af;
    }
    SamplerDesc clamp{};
    clamp.AddressU = clamp.AddressV = clamp.AddressW = TEXTURE_ADDRESS_CLAMP;
    SamplerDesc sky = clamp;
    sky.AddressU = TEXTURE_ADDRESS_WRAP;
    std::vector<ImmutableSamplerDesc> samplers;
    std::string name = psName ? psName : "";
    if (name == "StudioPS" || name == "DeferredPS")
        samplers.emplace_back(SHADER_TYPE_PIXEL, "CourtReflection", clamp);
    if (name == "GeometryPS" || name == "StudioPS") {
        for (auto t : {"BaseMap", "NormalMap", "MrMap", "EmissionMap"})
            samplers.emplace_back(SHADER_TYPE_PIXEL, t, tile);
        SamplerDesc volume{};
        volume.AddressU = volume.AddressV = volume.AddressW = TEXTURE_ADDRESS_WRAP;
        samplers.emplace_back(SHADER_TYPE_PIXEL, "SurfaceNoise", volume);
    } else if (name == "GeometryRtPS") {
        for (auto t : {"BaseMap", "NormalMap", "MrMap"})
            samplers.emplace_back(SHADER_TYPE_PIXEL, t, tile);
    }
    if (name == "TransparentPS" || name == "CutoutDepthPS")
        samplers.emplace_back(SHADER_TYPE_PIXEL, "BaseMap", tile);
    if (name == "MirrorPS" || name == "TransparentPS") samplers.emplace_back(SHADER_TYPE_PIXEL, "EmissionMap", tile);
    if (name == "ForwardPS") {
        samplers.emplace_back(SHADER_TYPE_PIXEL, "BaseMap", tile);
        samplers.emplace_back(SHADER_TYPE_PIXEL, "EmissionMap", tile);
    }
    if (name == "StudioPS" || name == "DeferredPS") {
        samplers.emplace_back(SHADER_TYPE_PIXEL, "Environment", sky);
        SamplerDesc comparison = clamp;
        comparison.MinFilter = comparison.MagFilter = FILTER_TYPE_COMPARISON_LINEAR;
        comparison.MipFilter = FILTER_TYPE_COMPARISON_POINT;
        comparison.ComparisonFunc = COMPARISON_FUNC_LESS_EQUAL;
        samplers.emplace_back(SHADER_TYPE_PIXEL, "Shadow", comparison);
    }
    if (name == "BloomPS" || name == "MeterPS" || name == "BloomReducePS")
        samplers.emplace_back(SHADER_TYPE_PIXEL, "Hdr", clamp);
    if (name == "BloomTentPS") samplers.emplace_back(SHADER_TYPE_PIXEL, "Bloom", clamp);
    if (name == "OutputPS") samplers.emplace_back(SHADER_TYPE_PIXEL, "Bloom", clamp);
    if (name == "DisplayPS") samplers.emplace_back(SHADER_TYPE_PIXEL, "DisplayImage", clamp);
    res.ImmutableSamplers = samplers.data();
    res.NumImmutableSamplers = static_cast<Uint32>(samplers.size());
    Pass result;
    dev->CreateGraphicsPipelineState(ci, &result.pipeline);
    if (!result.pipeline && shaderCache && shaderCache->retryCold(dev)) {
        shaders.clear();
        return make(vsName, psName, fmt, count, depth, mesh, blend, samples, depthEqual, alphaToCoverage);
    }
    if (!result.pipeline) throw std::runtime_error(pipelineFailure(dev, name, "default SM=default"));
    if (shaderCache) shaderCache->markPsoUpdated();
    pipelines.emplace(key, result.pipeline);
    return result;
}

Scene::Impl::Pass Scene::Impl::compute(const char *entry, bool ray) {
    auto cs = shader(SHADER_TYPE_COMPUTE, entry);
    if (!cs || cs->GetStatus(true) != SHADER_STATUS_READY)
        throw std::runtime_error(pipelineFailure(dev, entry, "DXC SM=cs_6_5"));
    ComputePipelineStateCreateInfo desc{entry};
    desc.pPSOCache = shaderCache ? shaderCache->psoCache() : nullptr;
    desc.pCS = cs;
    desc.PSODesc.ResourceLayout.DefaultVariableType = SHADER_RESOURCE_VARIABLE_TYPE_MUTABLE;
    SamplerDesc sky{};
    sky.AddressU = TEXTURE_ADDRESS_WRAP;
    sky.AddressV = sky.AddressW = TEXTURE_ADDRESS_CLAMP;
    ImmutableSamplerDesc environmentSampler{SHADER_TYPE_COMPUTE, "SkySampler", sky};
    if (ray) {
        desc.PSODesc.ResourceLayout.ImmutableSamplers = &environmentSampler;
        desc.PSODesc.ResourceLayout.NumImmutableSamplers = 1;
    }
    Pass pass;
    dev->CreateComputePipelineState(desc, &pass.pipeline);
    if (!pass.pipeline || pass.pipeline->GetStatus(true) != PIPELINE_STATE_STATUS_READY) {
        if (shaderCache && shaderCache->retryCold(dev)) {
            shaders.erase(entry);
            return compute(entry, ray);
        }
        throw std::runtime_error(pipelineFailure(dev, entry, "DXC SM=cs_6_5"));
    }
    if (shaderCache) shaderCache->markPsoUpdated();
    return pass;
}
