#include "scene_internal.hpp"

#include <algorithm>

using namespace Diligent;
using namespace render::scene_detail;

void Scene::Impl::ensureDebugPass() {
    if (!debug.pipeline) debug = make("FullVS", "DebugPS", &colorFormat, 1, false, false);
    if (!debug.resources && gbuf[0]) {
        bind(debug);
        for (int i = 0; i < 5; ++i) setResource(debug.resources, kGbufNames[i], srvOf(gbuf[i]));
    }
}

void Scene::Impl::ensureDisplayPass() {
    if (!displayPass.pipeline) displayPass = make("FullVS", "DisplayPS", &colorFormat, 1, false, false);
}

void Scene::Impl::upscaleTo(ITexture *sourceTex, ITextureView *target, bool skipSharpen) {
    if (!easuPass.pipeline) easuPass = make("FullVS", "EasuPS", &colorFormat, 1, false, false);
    if (!easuPass.resources || easuBoundSource != sourceTex) {
        bind(easuPass);
        setResource(easuPass.resources, "DisplayImage", srvOf(sourceTex));
        easuBoundSource = sourceTex;
    }
    if (skipSharpen || !upscaled) {
        fullscreen(easuPass, target);
        return;
    }
    if (!rcasPass.pipeline) rcasPass = make("FullVS", "RcasPS", &colorFormat, 1, false, false);
    if (!rcasPass.resources) {
        bind(rcasPass);
        setResource(rcasPass.resources, "DisplayImage", srvOf(upscaled));
    }
    fullscreen(easuPass, upscaled->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
    fullscreen(rcasPass, target);
}

void Scene::Impl::ensurePostPasses() {
    const auto linear = TEX_FORMAT_RGBA16_FLOAT;
    bool created = false;
    if (!meterPass.pipeline) { meterPass = make("FullVS", "MeterPS", &linear, 1, false, false); created = true; }
    if (!bloomPass.pipeline) { bloomPass = make("FullVS", "BloomPS", &linear, 1, false, false); created = true; }
    if (!output.pipeline) { output = make("FullVS", "OutputPS", &colorFormat, 1, false, false); created = true; }
    if ((created || !meterPass.resources || !bloomPass.resources || !output.resources) && width && gbuf[0] && hdr && bloom) {
        for (auto *p : {&meterPass, &bloomPass, &output}) {
            bind(*p);
            for (int i = 0; i < 5; i++) setResource(p->resources, kGbufNames[i], srvOf(gbuf[i]));
        }
        setResource(meterPass.resources, "Hdr", srvOf(hdr));
        setResource(bloomPass.resources, "Meter", srvOf(meter));
        setResource(output.resources, "Meter", srvOf(meter));
        setResource(bloomPass.resources, "Hdr", srvOf(hdr));
        setResource(output.resources, "Hdr", srvOf(hdr));
        setResource(output.resources, "Bloom", srvOf(bloom));
    }
}

void Scene::Impl::drawBloom(bool industrial) {
    if (industrial) {
        fullscreen(bloomPass, bloom->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
        return;
    }
    // Separate mip targets avoid sampling from an attachment that the backend
    // is still writing. The smallest mip starts the tent reconstruction.
    if (!bloomMips.front().highlights) {
        constexpr auto format = TEX_FORMAT_RGBA16_FLOAT;
        unsigned w = bloom->GetDesc().Width, h = bloom->GetDesc().Height;
        for (size_t i = 0; i < bloomMips.size(); ++i) {
            auto &level = bloomMips[i];
            level.highlights = texture("Bloom reduction", w, h, format, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
            level.reduce = make("FullVS", i ? "BloomReducePS" : "BloomPS", &format, 1, false, false);
            bind(level.reduce);
            setResource(level.reduce.resources, "Hdr", srvOf(i ? bloomMips[i - 1].highlights : hdr));
            if (!i) setResource(level.reduce.resources, "Meter", srvOf(meter));
            w = std::max(w / 2, 1u);
            h = std::max(h / 2, 1u);
        }
        ITexture *coarse = bloomMips.back().highlights;
        for (size_t i = bloomMips.size() - 1; i > 0; --i) {
            auto &level = bloomMips[i - 1];
            const auto &desc = level.highlights->GetDesc();
            level.filtered = i == 1 ? bloom : texture("Bloom tent", desc.Width, desc.Height, format,
                                                      BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
            level.reconstruct = make("FullVS", "BloomTentPS", &format, 1, false, false);
            bind(level.reconstruct);
            setResource(level.reconstruct.resources, "Hdr", srvOf(level.highlights));
            setResource(level.reconstruct.resources, "Bloom", srvOf(coarse));
            coarse = level.filtered;
        }
    }
    for (auto &level : bloomMips)
        fullscreen(level.reduce, level.highlights->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
    for (size_t i = bloomMips.size() - 1; i > 0; --i) {
        auto &level = bloomMips[i - 1];
        fullscreen(level.reconstruct, level.filtered->GetDefaultView(TEXTURE_VIEW_RENDER_TARGET));
    }
}

void Scene::Impl::releaseSsaoResources() {
    ssaoRaw.Release();
    ssaoBlurTmp.Release();
    ssaoFiltered.Release();
    ssaoPass.resources.Release();
    ssaoBlurH.resources.Release();
    ssaoBlurV.resources.Release();
}

void Scene::Impl::ensureSsaoPasses() {
    if (!width || !height || !gbuf[1] || !gbuf[2]) return;
    const auto aoFmt = TEX_FORMAT_R8_UNORM;
    if (!ssaoPass.pipeline) ssaoPass = make("FullVS", "SsaoPS", &aoFmt, 1, false, false);
    if (!ssaoBlurH.pipeline) ssaoBlurH = make("FullVS", "SsaoBlurHPS", &aoFmt, 1, false, false);
    if (!ssaoBlurV.pipeline) ssaoBlurV = make("FullVS", "SsaoBlurVPS", &aoFmt, 1, false, false);
    bool recreated = false;
    if (!ssaoRaw || ssaoRaw->GetDesc().Width != width || ssaoRaw->GetDesc().Height != height) {
        ssaoRaw = texture("SSAO raw", width, height, aoFmt, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
        ssaoBlurTmp = texture("SSAO blur H", width, height, aoFmt, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
        ssaoFiltered = texture("SSAO filtered", width, height, aoFmt, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
        recreated = true;
    }
    if (recreated || !ssaoPass.resources || !ssaoBlurH.resources || !ssaoBlurV.resources) {
        bind(ssaoPass);
        setResource(ssaoPass.resources, "DepthZ", srvOf(gbuf[2]));
        setResource(ssaoPass.resources, "Normals", srvOf(gbuf[1]));

        bind(ssaoBlurH);
        setResource(ssaoBlurH.resources, "SsaoInput", srvOf(ssaoRaw));
        setResource(ssaoBlurH.resources, "DepthZ", srvOf(gbuf[2]));
        setResource(ssaoBlurH.resources, "Normals", srvOf(gbuf[1]));

        bind(ssaoBlurV);
        setResource(ssaoBlurV.resources, "SsaoInput", srvOf(ssaoBlurTmp));
        setResource(ssaoBlurV.resources, "DepthZ", srvOf(gbuf[2]));
        setResource(ssaoBlurV.resources, "Normals", srvOf(gbuf[1]));

        if (!active->bindings.forwardMaterials.empty()) bindForwardInputs();
        rasterDeferred.resources.Release();
    }
}

void Scene::Impl::releaseSmaaResources() {
    smaaEdges.Release();
    smaaBlend.Release();
    smaaEdgePass.resources.Release();
    smaaWeightPass.resources.Release();
    smaaBlendPass.resources.Release();
    smaaBoundSource = nullptr;
}

void Scene::Impl::ensureSmaaPasses(ITexture *sourceTex) {
    if (!sourceTex || !width || !height) return;
    const auto rgFmt = TEX_FORMAT_RG8_UNORM;
    const auto rgbaFmt = TEX_FORMAT_RGBA8_UNORM;
    if (!smaaEdgePass.pipeline) smaaEdgePass = make("FullVS", "SmaaEdgePS", &rgFmt, 1, false, false);
    if (!smaaWeightPass.pipeline) smaaWeightPass = make("FullVS", "SmaaWeightPS", &rgbaFmt, 1, false, false);
    if (!smaaBlendPass.pipeline) smaaBlendPass = make("FullVS", "SmaaBlendPS", &colorFormat, 1, false, false);
    bool texRecreated = false;
    if (!smaaEdges || smaaEdges->GetDesc().Width != width || smaaEdges->GetDesc().Height != height) {
        smaaEdges = texture("SMAA edges", width, height, rgFmt, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
        smaaBlend = texture("SMAA blend weights", width, height, rgbaFmt, BIND_RENDER_TARGET | BIND_SHADER_RESOURCE);
        texRecreated = true;
    }
    if (texRecreated || !smaaWeightPass.resources) {
        bind(smaaWeightPass);
        setResource(smaaWeightPass.resources, "SmaaEdges", srvOf(smaaEdges));
    }
    if (texRecreated || smaaBoundSource != sourceTex || !smaaEdgePass.resources || !smaaBlendPass.resources) {
        bind(smaaEdgePass);
        setResource(smaaEdgePass.resources, "Mapped", srvOf(sourceTex));
        bind(smaaBlendPass);
        setResource(smaaBlendPass.resources, "Mapped", srvOf(sourceTex));
        setResource(smaaBlendPass.resources, "SmaaBlend", srvOf(smaaBlend));
        smaaBoundSource = sourceTex;
    }
}
