#include "overlay.hpp"
#include "file_io.hpp"
#include <imgui.h>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <stdexcept>
#include <vector>

using namespace Diligent;

namespace {

constexpr char uiShader[] = R"(
struct V {float2 p:ATTRIB0;float2 uv:ATTRIB1;float4 c:ATTRIB2;};
struct P {float4 p:SV_POSITION;float2 uv:TEXCOORD0;float4 c:COLOR0;};
P VS(V i){P o;o.p=float4(i.p,0,1);o.uv=i.uv;o.c=i.c;return o;}
Texture2D Atlas;SamplerState Atlas_sampler;
float4 PS(P i):SV_Target{return i.c*Atlas.Sample(Atlas_sampler,i.uv);}
)";

constexpr auto kTransition = RESOURCE_STATE_TRANSITION_MODE_TRANSITION;

} // namespace

Overlay::Overlay(IRenderDevice *d, TEXTURE_FORMAT fmt, const render::RenderOptionsSchema &schema)
    : schema_(schema), dev(d) {
    ImGui::CreateContext();
    auto &io = ImGui::GetIO();
    io.ConfigWindowsResizeFromEdges = false;
    io.ConfigWindowsMoveFromTitleBarOnly = true;
    io.IniFilename = nullptr;
    io.LogFilename = nullptr;
    io.BackendFlags |= ImGuiBackendFlags_RendererHasVtxOffset;

    auto compileShader = [&](SHADER_TYPE stage, const char *entry) {
        ShaderCreateInfo ci{};
        ci.Desc.Name = entry;
        ci.Desc.ShaderType = stage;
        ci.Desc.UseCombinedTextureSamplers = True;
        ci.Source = uiShader;
        ci.EntryPoint = entry;
        ci.SourceLanguage = SHADER_SOURCE_LANGUAGE_HLSL;
        RefCntAutoPtr<IShader> result;
        d->CreateShader(ci, &result);
        if (!result) throw std::runtime_error("HUD shader failed");
        return result;
    };
    auto vs = compileShader(SHADER_TYPE_VERTEX, "VS");
    auto ps = compileShader(SHADER_TYPE_PIXEL, "PS");

    GraphicsPipelineStateCreateInfo ci{};
    ci.PSODesc.Name = "Render ImGui Overlay";
    ci.pVS = vs;
    ci.pPS = ps;
    auto &g = ci.GraphicsPipeline;
    g.NumRenderTargets = 1;
    g.RTVFormats[0] = fmt;
    g.DepthStencilDesc.DepthEnable = False;
    g.RasterizerDesc.CullMode = CULL_MODE_NONE;
    g.RasterizerDesc.ScissorEnable = True;
    g.PrimitiveTopology = PRIMITIVE_TOPOLOGY_TRIANGLE_LIST;
    LayoutElement layout[] = {
        {0, 0, 2, VT_FLOAT32, False}, {1, 0, 2, VT_FLOAT32, False}, {2, 0, 4, VT_UINT8, True}};
    g.InputLayout = {layout, 3};
    auto &blend = g.BlendDesc.RenderTargets[0];
    blend.BlendEnable = True;
    blend.SrcBlend = BLEND_FACTOR_SRC_ALPHA;
    blend.DestBlend = BLEND_FACTOR_INV_SRC_ALPHA;
    blend.RenderTargetWriteMask = COLOR_MASK_RGB;
    ImmutableSamplerDesc sampler{SHADER_TYPE_PIXEL, "Atlas", SamplerDesc{}};
    ci.PSODesc.ResourceLayout.DefaultVariableType = SHADER_RESOURCE_VARIABLE_TYPE_MUTABLE;
    ci.PSODesc.ResourceLayout.ImmutableSamplers = &sampler;
    ci.PSODesc.ResourceLayout.NumImmutableSamplers = 1;
    d->CreateGraphicsPipelineState(ci, &pipeline);
    if (!pipeline) throw std::runtime_error("HUD pipeline failed");
    pipeline->CreateShaderResourceBinding(&binding, true);
    rebuildFonts(1.f);
}

Overlay::~Overlay() { ImGui::DestroyContext(); }

void Overlay::rebuildFonts(float requestedScale) {
    scale = requestedScale;
    auto &io = ImGui::GetIO();
    io.Fonts->Clear();
    chinese = false;

    ImFontGlyphRangesBuilder glyphs;
    glyphs.AddRanges(io.Fonts->GetGlyphRangesDefault());
    glyphs.AddRanges(io.Fonts->GetGlyphRangesChineseSimplifiedCommon());
    for (const auto &a : schema_.arenas) glyphs.AddText(a.cn.c_str());
    for (const auto &v : schema_.venues) glyphs.AddText(v.cn.c_str());
    for (const auto &[_, opt] : schema_.topLevel) {
        glyphs.AddText(opt.cn.c_str());
        glyphs.AddText(opt.tooltipCn.c_str());
        for (const auto &ch : opt.choices) glyphs.AddText(ch.cn.c_str());
    }
    for (const auto &[_, sec] : schema_.detailSections) {
        glyphs.AddText(sec.cn.c_str());
        for (const auto &grp : sec.groups) {
            glyphs.AddText(grp.cn.c_str());
            for (const auto &it : grp.items) {
                glyphs.AddText(it.cn.c_str());
                glyphs.AddText(it.tooltipCn.c_str());
                glyphs.AddText(it.disabledLabelCn.c_str());
                glyphs.AddText(it.hwRtLabelCn.c_str());
                for (const auto &ch : it.choices) glyphs.AddText(ch.cn.c_str());
            }
        }
    }
    for (const auto &item : schema_.chineseText) glyphs.AddText(item.second.c_str());
    glyphs.AddText("°±·×αθφ–—");

    ImVector<ImWchar> ranges;
    glyphs.BuildRanges(&ranges);

    for (const auto &path : render::platform::candidateCjkFonts()) {
        std::error_code ec;
        if (!std::filesystem::is_regular_file(path, ec)) continue;
        std::vector<unsigned char> bytes;
        try {
            bytes = render::readBinary(path);
        } catch (const std::runtime_error &) {
            continue;
        }
        // Transfer an ImGui allocation to the atlas, which can outlive this function.
        void *data = ImGui::MemAlloc(bytes.size());
        std::memcpy(data, bytes.data(), bytes.size());
        if (io.Fonts->AddFontFromMemoryTTF(data, static_cast<int>(bytes.size()),
                                            std::round(18.f * scale), nullptr, ranges.Data)) {
            chinese = true;
            break;
        }
        ImGui::MemFree(data);
    }
    if (!chinese) {
        ImFontConfig font{};
        font.SizePixels = std::round(18.f * scale);
        io.Fonts->AddFontDefault(&font);
    }
    applyPanelStyle(scale);

    unsigned char *pixels = nullptr;
    int fw = 0, fh = 0;
    io.Fonts->GetTexDataAsRGBA32(&pixels, &fw, &fh);
    TextureDesc td{};
    td.Type = RESOURCE_DIM_TEX_2D;
    td.Width = static_cast<Uint32>(fw);
    td.Height = static_cast<Uint32>(fh);
    td.Format = TEX_FORMAT_RGBA8_UNORM;
    td.BindFlags = BIND_SHADER_RESOURCE;
    td.Usage = USAGE_IMMUTABLE;
    TextureSubResData sub{pixels, static_cast<Uint64>(fw * 4)};
    TextureData init{&sub, 1};
    RefCntAutoPtr<ITexture> atlas;
    dev->CreateTexture(td, &init, &atlas);
    if (!atlas) throw std::runtime_error("HUD font atlas failed");
    binding->GetVariableByName(SHADER_TYPE_PIXEL, "Atlas")
        ->Set(atlas->GetDefaultView(TEXTURE_VIEW_SHADER_RESOURCE), SET_SHADER_RESOURCE_FLAG_ALLOW_OVERWRITE);
    io.Fonts->SetTexID(1);
}

void Overlay::draw(IDeviceContext *ctx, ITextureView *target) {
    const auto *data = ImGui::GetDrawData();
    if (!data || !data->TotalVtxCount) return;

    vertices_.clear();
    indices_.clear();
    vertices_.reserve(data->TotalVtxCount);
    indices_.reserve(data->TotalIdxCount);
    const float sx = 2.f / data->DisplaySize.x, sy = 2.f / data->DisplaySize.y;
    for (int i = 0; i < data->CmdListsCount; ++i) {
        const auto *list = data->CmdLists[i];
        for (const auto &v : list->VtxBuffer)
            vertices_.push_back({v.pos.x * sx - 1.f, 1.f - v.pos.y * sy, v.uv.x, v.uv.y, v.col});
        for (const auto idx : list->IdxBuffer) indices_.push_back(static_cast<uint32_t>(idx));
    }

    const unsigned ring = bufferRing++ % vertexRing.size();
    auto &vertexBuffer = vertexRing[ring];
    auto &indexBuffer = indexRing[ring];
    auto upload = [&](auto &buffer, const auto &src, BIND_FLAGS flag) {
        const Uint64 bytes = src.size() * sizeof(src[0]);
        if (!buffer || buffer->GetDesc().Size < bytes) {
            buffer.Release();
            BufferDesc d{};
            d.Size = bytes * 2;
            d.BindFlags = flag;
            d.Usage = USAGE_DYNAMIC;
            d.CPUAccessFlags = CPU_ACCESS_WRITE;
            dev->CreateBuffer(d, nullptr, &buffer);
            if (!buffer) throw std::runtime_error("HUD geometry allocation failed");
        }
        void *dst = nullptr;
        ctx->MapBuffer(buffer, MAP_WRITE, MAP_FLAG_DISCARD, dst);
        if (!dst) return false;
        std::memcpy(dst, src.data(), bytes);
        ctx->UnmapBuffer(buffer, MAP_WRITE);
        return true;
    };
    if (!upload(vertexBuffer, vertices_, BIND_VERTEX_BUFFER) ||
        !upload(indexBuffer, indices_, BIND_INDEX_BUFFER)) {
        return;
    }

    const auto &td = target->GetTexture()->GetDesc();
    Viewport vp{0, 0, static_cast<float>(td.Width), static_cast<float>(td.Height), 0, 1};
    ctx->SetViewports(1, &vp, td.Width, td.Height);
    ctx->SetRenderTargets(1, &target, nullptr, kTransition);
    ctx->SetPipelineState(pipeline);
    ctx->CommitShaderResources(binding, kTransition);
    IBuffer *vb = vertexBuffer;
    Uint64 off = 0;
    ctx->SetVertexBuffers(0, 1, &vb, &off, kTransition);
    ctx->SetIndexBuffer(indexBuffer, 0, kTransition);

#ifndef NDEBUG
    constexpr DRAW_FLAGS kOverlayDrawFlags = DRAW_FLAG_VERIFY_ALL;
#else
    constexpr DRAW_FLAGS kOverlayDrawFlags = DRAW_FLAG_NONE;
#endif
    unsigned vtxOffset = 0, idxOffset = 0;
    for (int i = 0; i < data->CmdListsCount; ++i) {
        const auto *list = data->CmdLists[i];
        for (const auto &cmd : list->CmdBuffer) {
            Rect sc{static_cast<Int32>(std::max(0.f, cmd.ClipRect.x)),
                    static_cast<Int32>(std::max(0.f, cmd.ClipRect.y)),
                    static_cast<Int32>(std::min(static_cast<float>(td.Width), cmd.ClipRect.z)),
                    static_cast<Int32>(std::min(static_cast<float>(td.Height), cmd.ClipRect.w))};
            if (sc.right <= sc.left || sc.bottom <= sc.top) continue;
            ctx->SetScissorRects(1, &sc, 0, 0);
            DrawIndexedAttribs draw{cmd.ElemCount, VT_UINT32, kOverlayDrawFlags};
            draw.FirstIndexLocation = idxOffset + cmd.IdxOffset;
            draw.BaseVertex = static_cast<Int32>(vtxOffset + cmd.VtxOffset);
            ctx->DrawIndexed(draw);
        }
        vtxOffset += static_cast<unsigned>(list->VtxBuffer.Size);
        idxOffset += static_cast<unsigned>(list->IdxBuffer.Size);
    }
}
