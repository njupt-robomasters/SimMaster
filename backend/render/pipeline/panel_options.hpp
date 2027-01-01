#pragma once
#include "options.hpp"
#include <imgui.h>

namespace render {

void alignPanelField(float scale);

// The tooltip anchor is the outer settings window even inside a detail child.
struct PanelOptions {
    const RenderOptionsSchema &schema;
    bool useChinese;
    unsigned w, h;
    float scale;
    ImVec2 pos, size;
    int hintPreview;

    void fieldRow(const char *title, const char *description = nullptr, int preview = 0) const;
    bool comboChoices(const char *id, const char *title, int &index, const std::vector<ChoiceMeta> &items,
                      const char *description = nullptr, int preview = 0, unsigned mask = ~0u,
                      const char *overrideName = nullptr) const;
    void draw(PanelState &s, bool supported, const std::vector<std::string> &devices) const;

  private:
    const char *tr(const char *key) const { return schema.text(key, useChinese); }
    const char *optLabel(const char *key, const char *fallbackCn, const char *fallbackEn) const;
    const char *optTooltip(const char *key, const char *fallbackCn) const;
    void hint(const char *description, int preview) const;
    template<class T>
    bool control(const char *key, const char *fallbackCn, const char *fallbackEn, T &value,
                 T minimum, T maximum, const char *fallbackTip, int preview = 0, const char *fmt = nullptr) const;
    void drawQuality(PanelState &s, bool supported) const;
    void drawRayTracing(PanelState &s, bool supported) const;
    void drawImaging(PanelState &s) const;
};

} // namespace render
