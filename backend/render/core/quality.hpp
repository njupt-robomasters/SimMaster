#pragma once
#include <algorithm>
#include <tuple>

struct Quality {
    bool pbr = true;
    unsigned samples = 2; // 1 (off), 2, 4, 8
    bool edge = true;
    int shadow = 1;
    unsigned filter = 8;
    bool ao = false;

    static Quality preset(int tier) {
        if (tier == 1) return {false, 1, false, 0, 1, false};
        if (tier == 2) return {true, 2, true, 1, 8, false};
        return {true, 4, true, 2, 16, true};
    }
    auto values() const { return std::tie(pbr, samples, edge, shadow, filter, ao); }
    bool operator!=(const Quality &other) const { return values() != other.values(); }
    bool operator==(const Quality &other) const { return values() == other.values(); }
};

// GPU mode IDs shared by the render passes: 0 = off, 2 = balanced, 3 = full.
struct RaySettings {
    int shadow = 2, ao = 1, reflections = 2;
    float cutoff = .56f, bounce = 1.f, spill = 1.f, history = .85f;
    bool gi = false, denoise = true;

    static RaySettings preset(int mode) {
        if (mode == 3) return {6, 3, 4, .95f, 1.f, 1.f, .90f, true, true};
        return {}; // balanced (2) and non-HW defaults
    }
    auto values() const { return std::tie(shadow, ao, reflections, cutoff, bounce, spill, history, gi, denoise); }
    bool operator!=(const RaySettings &other) const { return values() != other.values(); }
};

struct Imaging {
    bool automatic = true, bloom = true, white = true;
    float fovDeg = 68.f;
    float gainDb = 0.f;
    float ev = .065f, strength = .085f, threshold = .85f, core = .018f;
    float temperature = -.029f, tint = .012f, gamma = 1.03f, contrast = 1.035f, saturation = 1.06f;

    static Imaging preset(int index) {
        Imaging value;
        if (index == 1) {
            value.fovDeg = 82.f;
            value.strength = .115f;
            value.threshold = .76f;
            value.ev = .31f;
            value.temperature = .047f;
            value.tint = .021f;
            value.gamma = 1.09f;
            value.contrast = 1.045f;
            value.saturation = 1.32f;
            value.core = .012f;
        } else if (index == 2) {
            value.fovDeg = 56.f;
            value.automatic = false;
            value.bloom = false;
            value.white = false;
            value.ev = 0.f;
            value.strength = 0.f;
            value.core = 0.f;
            value.tint = value.temperature = 0.f;
            value.gamma = value.contrast = value.saturation = 1.f;
        }
        return value;
    }
};

struct QualityLimits {
    unsigned basic = 1, hdr = 1, filter = 1;
    unsigned mask(bool pbr) const { return pbr ? hdr : basic; }
    Quality effective(Quality q) const {
        if (q.samples != 1 && q.samples != 2 && q.samples != 4 && q.samples != 8) q.samples = 2;
        while (q.samples > 1 && !(mask(q.pbr) & q.samples)) q.samples /= 2;
        q.filter = std::min(q.filter, filter);
        if (!q.pbr) {
            q.edge = q.ao = false;
            q.shadow = 0;
        }
        return q;
    }
};
