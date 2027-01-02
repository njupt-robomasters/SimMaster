#pragma once
#include "options.hpp"
#include "platform/platform.hpp"
#include "scene.hpp"
#include <array>
#include <string>
#include <vector>

class Overlay {
  public:
    Overlay(Diligent::IRenderDevice *, Diligent::TEXTURE_FORMAT, const render::RenderOptionsSchema &schema);
    ~Overlay();

    void frame(unsigned w, unsigned h, float dt, const std::string &gpu, bool supported,
               render::PanelState &state, float &speed, unsigned renderWidth, unsigned renderHeight,
               unsigned windowWidth, unsigned windowHeight, const std::vector<std::string> &devices,
               const render::platform::SystemLoad &load, PropState &props, bool hasProps);

    void setRenderMs(float value) {
        if (value <= 0) return;
        if (renderMilliseconds == 0) renderMilliseconds = value;
        else renderMilliseconds += (value - renderMilliseconds) * .12f;
    }

    void draw(Diligent::IDeviceContext *, Diligent::ITextureView *);

    render::platform::UiRect mainRect{};
    render::platform::UiRect propsRect{};

  private:
    static void applyPanelStyle(float scale);
    bool pressed(const char *name, bool active, float width);
    void alignField();
    void propPanel(render::PanelState &, PropState &);
    void rebuildFonts(float requestedScale);

    const render::RenderOptionsSchema &schema_;
    bool chinese = false;
    float scale = 0, frameSeconds = 0, renderMilliseconds = 0;
    Diligent::IRenderDevice *dev;
    Diligent::RefCntAutoPtr<Diligent::IPipelineState> pipeline;
    Diligent::RefCntAutoPtr<Diligent::IShaderResourceBinding> binding;
    std::array<Diligent::RefCntAutoPtr<Diligent::IBuffer>, 3> vertexRing, indexRing;
    unsigned bufferRing = 0;
    struct Vertex {
        float x, y, u, v;
        uint32_t c;
    };
    std::vector<Vertex> vertices_;
    std::vector<uint32_t> indices_;
};
