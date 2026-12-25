using L = SimMaster.Core.LocalizationService;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace SimMaster.Core;

/// <summary>
/// Persisted in settings.json and pushed to SimRender via render.applySettings JSON-RPC.
/// </summary>
public sealed class RenderSettings
{
    public int Device { get; set; } = 0;
    /// <summary>Official frame rate cap tier: strictly 30, 60, or 120 FPS (default 60).</summary>
    public int TargetFps { get; set; } = 60;
    public bool VSync { get; set; } = false;
    public string Venue { get; set; } = "default_studio";
    public PlateMaterial PlateMaterial { get; set; } = PlateMaterial.Carbon3K;
    public CncMaterial CncMaterial { get; set; } = CncMaterial.BlackAnodized;

    public string QualityPreset { get; set; } = "medium"; // basic | medium | high | custom
    public string Material { get; set; } = "pbr";       // basic | pbr
    public string Msaa { get; set; } = "2";             // off | 2 | 4 | 8
    public bool EdgeSmoothing { get; set; } = true;
    public string ShadowQuality { get; set; } = "standard"; // off | standard | fine
    public string Anisotropy { get; set; } = "8";      // 1 | 2 | 4 | 8 | 16
    public bool AmbientOcclusion { get; set; }

    public string RayTracing { get; set; } = "balanced"; // off | simulated | balanced | full | custom
    public int RtShadowSamples { get; set; } = 2;        // 1..8
    public int RtAoSamples { get; set; } = 1;            // 0..4 (0 = off)
    public int RtReflectionRays { get; set; } = 2;       // 0..4
    public float RtRoughnessCutoff { get; set; } = 0.56f;
    public bool RtDiffuseGi { get; set; } = false;
    public float RtBounceScale { get; set; } = 1.0f;
    public float RtLightSpill { get; set; } = 1.0f;
    public bool RtDenoise { get; set; } = true;
    public float RtHistoryBlend { get; set; } = 0.85f;

    public string ImagingPreset { get; set; } = "broadcast"; // broadcast | fpv | hikvision | custom
    public float FovDeg { get; set; } = 68.0f;
    private int _delayMs;
    public int DelayMs
    {
        get => _delayMs;
        set => _delayMs = (Math.Clamp(value, 0, 250) + 5) / 10 * 10;
    }
    public bool AutoExposure { get; set; } = true;
    public float ExposureEv { get; set; } = 0.065f;
    public float ExposureMs { get; set; } = 2.0f;
    public float GainDb { get; set; }
    public float Gamma { get; set; } = 1.03f;
    public float Contrast { get; set; } = 1.035f;
    public float Saturation { get; set; } = 1.06f;
    public float Temperature { get; set; } = -0.029f;
    public float Tint { get; set; } = 0.012f;
    public bool Bloom { get; set; } = true;
    public float BloomStrength { get; set; } = 0.085f;
    public float BloomThreshold { get; set; } = 0.85f;
    public bool WhiteCore { get; set; } = true;
    public float WhiteCoreStrength { get; set; } = 0.018f;

    public bool IsHardwareRtActive(bool hwRtSupported) =>
        hwRtSupported && RayTracing is "balanced" or "full" or "custom";

    public (int Width, int Height) ComputeRenderSize(int windowWidth, int windowHeight)
    {
        int width = Math.Clamp(windowWidth, 64, 7680);
        int height = Math.Clamp(windowHeight, 64, 4320);
        return (width, height);
    }

    /// <summary>
    /// Internal 3D rendering budget fixed to 1920x1080 (2,073,600 px). Viewports within budget render 1:1;
    /// larger displays render at aspect-exact 1080p budget and upscale on GPU to exact output physical pixels.
    /// </summary>
    public static (int Width, int Height) ComputeInternalRenderSize(int outputWidth, int outputHeight)
    {
        const long budget = 1920L * 1080L;
        int width = Math.Clamp(outputWidth, 64, 7680);
        int height = Math.Clamp(outputHeight, 64, 4320);
        if ((long)width * height <= budget) return (width, height);

        double scale = Math.Sqrt((double)budget / ((long)width * height));
        int rw = Math.Clamp((int)Math.Round(width * scale) & ~1, 64, width);
        int rh = Math.Clamp((int)Math.Round(height * scale) & ~1, 64, height);
        return (rw, rh);
    }

    public static int NormalizeOfficialTargetFps(int raw) => raw switch
    {
        <= 0 => 60,
        <= 45 => 30,
        <= 90 => 60,
        _ => 120
    };

    public RenderSettings NormalizedCopy()
    {
        var copy = (RenderSettings)MemberwiseClone();
        copy.Normalize();
        return copy;
    }

    public void Normalize()
    {
        Device = Math.Max(0, Device);
        TargetFps = NormalizeOfficialTargetFps(TargetFps);
        if (Venue is not ("default_studio" or "none")) Venue = "default_studio";
        if (!Enum.IsDefined(PlateMaterial)) PlateMaterial = PlateMaterial.Carbon3K;
        if (!Enum.IsDefined(CncMaterial)) CncMaterial = CncMaterial.BlackAnodized;
        if (QualityPreset is not ("basic" or "medium" or "high" or "custom")) QualityPreset = "medium";
        if (Material is not ("basic" or "pbr")) Material = "pbr";
        Msaa = NormalizeAntiAliasing(Msaa);
        if (ShadowQuality is not ("off" or "standard" or "fine")) ShadowQuality = "standard";
        if (Anisotropy is not ("1" or "2" or "4" or "8" or "16")) Anisotropy = "8";

        if (RayTracing is not ("off" or "simulated" or "balanced" or "full" or "custom")) RayTracing = "balanced";

        RtShadowSamples = Math.Clamp(RtShadowSamples, 1, 8);
        RtAoSamples = Math.Clamp(RtAoSamples, 0, 4);
        RtReflectionRays = Math.Clamp(RtReflectionRays, 0, 4);
        RtRoughnessCutoff = Math.Clamp(RtRoughnessCutoff, 0f, 1f);
        RtBounceScale = Math.Clamp(RtBounceScale, 0f, 3f);
        RtLightSpill = Math.Clamp(RtLightSpill, 0f, 3f);
        RtHistoryBlend = Math.Clamp(RtHistoryBlend, 0f, .97f);

        if (ImagingPreset is not ("broadcast" or "fpv" or "hikvision" or "custom")) ImagingPreset = "broadcast";
        FovDeg = Math.Clamp(FovDeg, 45.0f, 105.0f);
        ExposureEv = Math.Clamp(ExposureEv, -3.0f, 3.0f);
        ExposureMs = Math.Clamp(ExposureMs, 0.1f, 30.0f);
        GainDb = Math.Clamp(GainDb, 0f, 24f);
        if (ImagingPreset == "hikvision") AutoExposure = false;
        Gamma = Math.Clamp(Gamma, 0.65f, 1.50f);
        Contrast = Math.Clamp(Contrast, 0.50f, 1.60f);
        Saturation = Math.Clamp(Saturation, 0.0f, 2.0f);
        Temperature = Math.Clamp(Temperature, -0.30f, 0.30f);
        Tint = Math.Clamp(Tint, -0.20f, 0.20f);
        BloomStrength = Math.Clamp(BloomStrength, 0.0f, 0.45f);
        BloomThreshold = Math.Clamp(BloomThreshold, 0.10f, 4.0f);
        WhiteCoreStrength = Math.Clamp(WhiteCoreStrength, 0.0f, 0.08f);
    }

    public static string NormalizeAntiAliasing(string? raw) => (raw ?? string.Empty).Trim().ToLowerInvariant() switch
    {
        "off" or "1" or "none" => "off",
        "2" or "msaa2" or "ssaa125" or "1.25x" => "2",
        "4" or "msaa4" or "ssaa150" or "1.5x" => "4",
        "8" or "msaa8" => "8",
        _ => "2"
    };

    public void ApplyQualityPreset(string preset)
    {
        QualityPreset = preset;
        switch (preset)
        {
            case "basic":
                Material = "basic"; Msaa = "off"; EdgeSmoothing = false;
                ShadowQuality = "off"; Anisotropy = "1"; AmbientOcclusion = false;
                break;
            case "medium":
                Material = "pbr"; Msaa = "2"; EdgeSmoothing = true;
                ShadowQuality = "standard"; Anisotropy = "8"; AmbientOcclusion = false;
                break;
            case "high":
                Material = "pbr"; Msaa = "4"; EdgeSmoothing = true;
                ShadowQuality = "fine"; Anisotropy = "16"; AmbientOcclusion = true;
                break;
        }
    }

    public void ApplyRayTracingPreset(string preset)
    {
        RayTracing = preset;
        switch (preset)
        {
            case "off":
            case "simulated":
            case "balanced":
                RtShadowSamples = 2; RtAoSamples = 1; RtReflectionRays = 2;
                RtRoughnessCutoff = 0.56f; RtDiffuseGi = false; RtBounceScale = 1.0f; RtLightSpill = 1.0f;
                RtDenoise = true; RtHistoryBlend = 0.85f;
                break;
            case "full":
                RtShadowSamples = 6; RtAoSamples = 3; RtReflectionRays = 4;
                RtRoughnessCutoff = 0.95f; RtDiffuseGi = true; RtBounceScale = 1.0f; RtLightSpill = 1.0f;
                RtDenoise = true; RtHistoryBlend = 0.90f;
                break;
        }
    }

    public void ApplyImagingPreset(string preset)
    {
        ImagingPreset = preset;
        if (preset is "broadcast" or "fpv" or "hikvision") DelayMs = 0;
        switch (preset)
        {
            case "broadcast":
                FovDeg = 68.0f;
                AutoExposure = true; ExposureEv = 0.065f; ExposureMs = 2.0f; GainDb = 0f;
                Gamma = 1.03f; Contrast = 1.035f; Saturation = 1.06f; Temperature = -0.029f; Tint = 0.012f;
                Bloom = true; BloomStrength = 0.085f; BloomThreshold = 0.85f; WhiteCore = true; WhiteCoreStrength = 0.018f;
                break;
            case "fpv":
                FovDeg = 82.0f;
                AutoExposure = true; ExposureEv = 0.31f; ExposureMs = 2.0f; GainDb = 0f;
                Gamma = 1.09f; Contrast = 1.045f; Saturation = 1.32f; Temperature = 0.047f; Tint = 0.021f;
                Bloom = true; BloomStrength = 0.115f; BloomThreshold = 0.76f; WhiteCore = true; WhiteCoreStrength = 0.012f;
                break;
            case "hikvision":
                FovDeg = 56.0f;
                AutoExposure = false; ExposureEv = 0.0f; ExposureMs = 2.0f; GainDb = 0f;
                Gamma = 1.0f; Contrast = 1.0f; Saturation = 1.0f; Temperature = 0.0f; Tint = 0.0f;
                Bloom = true; BloomStrength = 0.035f; BloomThreshold = 0.85f; WhiteCore = true; WhiteCoreStrength = 0.01f;
                break;
        }
    }

    public int ResolveEffectiveTargetFps(int displayRefreshHz)
    {
        var tier = NormalizeOfficialTargetFps(TargetFps);
        return VSync && displayRefreshHz >= 24 ? Math.Min(tier, displayRefreshHz) : tier;
    }

    public JsonObject ToRpcJson(float? fovDegOverride = null, int? effectiveTargetFpsOverride = null)
    {
        Normalize();
        var effectiveFov = Math.Clamp(fovDegOverride ?? FovDeg, 45f, 105f);
        var paceFps = effectiveTargetFpsOverride.HasValue && effectiveTargetFpsOverride.Value >= 24
            ? Math.Clamp(effectiveTargetFpsOverride.Value, 24, 360)
            : TargetFps;
        return new JsonObject
        {
            ["language"] = L.Locale,
            ["device"] = Device,
            ["targetFps"] = TargetFps,
            ["paceFps"] = paceFps,
            ["vsync"] = VSync,
            ["venue"] = Venue,
            ["plateMaterial"] = (int)PlateMaterial,
            ["cncMaterial"] = (int)CncMaterial,
            ["qualityPreset"] = QualityPreset,
            ["material"] = Material,
            ["msaa"] = Msaa,
            ["edgeSmoothing"] = EdgeSmoothing,
            ["shadowQuality"] = ShadowQuality,
            ["anisotropy"] = Anisotropy,
            ["ambientOcclusion"] = AmbientOcclusion,
            ["rayTracing"] = RayTracing,
            ["rtShadowSamples"] = RtShadowSamples,
            ["rtAoSamples"] = RtAoSamples,
            ["rtReflectionRays"] = RtReflectionRays,
            ["rtRoughnessCutoff"] = (double)RtRoughnessCutoff,
            ["rtDiffuseGi"] = RtDiffuseGi,
            ["rtBounceScale"] = (double)RtBounceScale,
            ["rtLightSpill"] = (double)RtLightSpill,
            ["rtDenoise"] = RtDenoise,
            ["rtHistoryBlend"] = (double)RtHistoryBlend,
            ["imagingPreset"] = ImagingPreset,
            ["delayMs"] = DelayMs,
            ["autoExposure"] = AutoExposure,
            ["exposureEv"] = (double)ExposureEv,
            ["exposureMs"] = (double)ExposureMs,
            ["gainDb"] = (double)GainDb,
            ["gamma"] = (double)Gamma,
            ["contrast"] = (double)Contrast,
            ["saturation"] = (double)Saturation,
            ["temperature"] = (double)Temperature,
            ["tint"] = (double)Tint,
            ["bloom"] = Bloom,
            ["bloomStrength"] = (double)BloomStrength,
            ["bloomThreshold"] = (double)BloomThreshold,
            ["whiteCore"] = WhiteCore,
            ["whiteCoreStrength"] = (double)WhiteCoreStrength,
            ["fovDeg"] = (double)effectiveFov
        };
    }

    public string GetQualityDisplayName() => QualityPreset switch
    {
        "basic" => L.Get("renderModels.Clay"),
        "medium" => L.Get("renderModels.Standard"),
        "high" => L.Get("renderModels.High"),
        _ => L.Get("renderModels.Custom")
    };

    public string GetRayTracingDisplayName(bool hwRtSupported) => RayTracing switch
    {
        "off" => L.Get("renderModels.RtOff"),
        "simulated" => L.Get("renderModels.Simulated"),
        "balanced" => hwRtSupported ? L.Get("renderModels.BalancedRt") : L.Get("renderModels.Simulated"),
        "full" => hwRtSupported ? L.Get("renderModels.FullRt") : L.Get("renderModels.Simulated"),
        _ => hwRtSupported ? L.Get("renderModels.CustomRt") : L.Get("renderModels.Simulated")
    };
}

public sealed record FieldPropsStateSnapshot(
    int Tab,
    int Team,
    int EnergySpec,
    bool EnergyBig,
    bool EnergyRunning,
    bool Reverse,
    int Difficulty,
    bool Locked,
    bool InStepMode,
    bool CanStep,
    int StepCurrent,
    int StepTotal,
    BasePropState[] Base,
    StationPropState[] Station,
    EnergyPropState[] Energy,
    OutpostPropState[] Outpost,
    CorePropState[] Core, double RuneAngle = 0)
{
    public static FieldPropsStateSnapshot Default { get; } = new(
        Tab: 0, Team: 0, EnergySpec: 0, EnergyBig: false, EnergyRunning: false, Reverse: false,
        Difficulty: 0, Locked: false, InStepMode: false, CanStep: false, StepCurrent: 0, StepTotal: 0,
        Base: [new(10000, 0, 0), new(10000, 0, 0)],
        Station: [new(0, 0), new(0, 0)],
        Energy: [new(false, 0, 0, false, 0, 0, [0, 0, 0, 0, 0]), new(false, 0, 0, false, 0, 0, [0, 0, 0, 0, 0])],
        Outpost: [new(1000, 0, false, false), new(1000, 0, false, false)],
        Core: [new(1, 0, 0, 0, [0, 0, 0], [0, 0, 0], [0, 0, 0, 0, 0, 0], [0, 0, 0]),
               new(1, 0, 0, 0, [0, 0, 0], [0, 0, 0], [0, 0, 0, 0, 0, 0], [0, 0, 0])]);

    public static FieldPropsStateSnapshot? TryParse(JsonElement el)
    {
        if (el.ValueKind != JsonValueKind.Object) return null;
        int GetInt(JsonElement o, string k, int def = 0)
        {
            if (!o.TryGetProperty(k, out var p)) return def;
            if (p.ValueKind == JsonValueKind.Number && p.TryGetInt32(out var v)) return v;
            if (p.ValueKind == JsonValueKind.True) return 1;
            if (p.ValueKind == JsonValueKind.False) return 0;
            return def;
        }
        double GetDbl(JsonElement o, string k, double def = 0) =>
            o.TryGetProperty(k, out var p) && p.ValueKind == JsonValueKind.Number && p.TryGetDouble(out var v) ? v : def;
        bool GetBool(JsonElement o, string k, bool def = false) =>
            o.TryGetProperty(k, out var p) && (p.ValueKind == JsonValueKind.True || p.ValueKind == JsonValueKind.False) ? p.GetBoolean() : def;
        int[] GetIntArr(JsonElement o, string k, int len)
        {
            var r = new int[len];
            if (o.TryGetProperty(k, out var a) && a.ValueKind == JsonValueKind.Array)
            {
                var i = 0;
                foreach (var it in a.EnumerateArray())
                {
                    if (i >= len) break;
                    if (it.ValueKind == JsonValueKind.Number && it.TryGetInt32(out var v)) r[i] = v;
                    i++;
                }
            }
            return r;
        }
        double[] GetDblArr(JsonElement o, string k, int len)
        {
            var r = new double[len];
            if (o.TryGetProperty(k, out var a) && a.ValueKind == JsonValueKind.Array)
            {
                var i = 0;
                foreach (var it in a.EnumerateArray())
                {
                    if (i >= len) break;
                    if (it.ValueKind == JsonValueKind.Number && it.TryGetDouble(out var v)) r[i] = v;
                    i++;
                }
            }
            return r;
        }

        var bases = new BasePropState[2];
        var stations = new StationPropState[2];
        var energies = new EnergyPropState[2];
        var outposts = new OutpostPropState[2];
        var cores = new CorePropState[2];
        for (var s = 0; s < 2; s++)
        {
            bases[s] = Default.Base[s];
            stations[s] = Default.Station[s];
            energies[s] = Default.Energy[s];
            outposts[s] = Default.Outpost[s];
            cores[s] = Default.Core[s];
        }

        if (el.TryGetProperty("base", out var ba) && ba.ValueKind == JsonValueKind.Array)
        {
            var i = 0;
            foreach (var it in ba.EnumerateArray())
            {
                if (i >= 2) break;
                bases[i++] = new BasePropState(GetInt(it, "hp", 10000), GetDbl(it, "opening"), GetDbl(it, "offsetMm"));
            }
        }
        if (el.TryGetProperty("station", out var sa) && sa.ValueKind == JsonValueKind.Array)
        {
            var i = 0;
            foreach (var it in sa.EnumerateArray())
            {
                if (i >= 2) break;
                stations[i++] = new StationPropState(GetDbl(it, "door"), GetInt(it, "status"));
            }
        }
        if (el.TryGetProperty("energy", out var ea) && ea.ValueKind == JsonValueKind.Array)
        {
            var i = 0;
            foreach (var it in ea.EnumerateArray())
            {
                if (i >= 2) break;
                energies[i++] = new EnergyPropState(
                    GetBool(it, "custom"), GetInt(it, "stage"), GetInt(it, "action"),
                    GetBool(it, "waiting"), GetInt(it, "progress"), GetInt(it, "center"),
                    GetIntArr(it, "blades", 5));
            }
        }
        if (el.TryGetProperty("outpost", out var oa) && oa.ValueKind == JsonValueKind.Array)
        {
            var i = 0;
            foreach (var it in oa.EnumerateArray())
            {
                if (i >= 2) break;
                outposts[i++] = new OutpostPropState(GetInt(it, "hp", 1000), GetInt(it, "color"), GetBool(it, "spinning"),
                    GetBool(it, "reverse"), GetDbl(it, "angle"), GetDbl(it, "angularSpeed"));
            }
        }
        if (el.TryGetProperty("core", out var ca) && ca.ValueKind == JsonValueKind.Array)
        {
            var i = 0;
            foreach (var it in ca.EnumerateArray())
            {
                if (i >= 2) break;
                cores[i++] = new CorePropState(
                    GetInt(it, "level", 1), GetInt(it, "stage"), GetInt(it, "target"), GetDbl(it, "residual"),
                    GetIntArr(it, "color", 3), GetIntArr(it, "mode", 3), GetDblArr(it, "pose", 6), GetDblArr(it, "tracks", 3),
                    GetDblArr(it, "jointDegrees", 6));
            }
        }

        return new FieldPropsStateSnapshot(
            Tab: GetInt(el, "tab"),
            Team: GetInt(el, "team"),
            EnergySpec: GetInt(el, "energySpec"),
            EnergyBig: GetBool(el, "energyBig"),
            EnergyRunning: GetBool(el, "energyRunning"),
            Reverse: GetBool(el, "reverse"),
            Difficulty: GetInt(el, "difficulty"),
            Locked: GetBool(el, "locked"),
            InStepMode: GetBool(el, "inStepMode"),
            CanStep: GetBool(el, "canStep"),
            StepCurrent: GetInt(el, "stepCurrent"),
            StepTotal: GetInt(el, "stepTotal"),
            Base: bases,
            Station: stations,
            Energy: energies,
            Outpost: outposts,
            Core: cores, RuneAngle: GetDbl(el, "runeAngle"));
    }
}

public sealed record BasePropState(int Hp, double Opening, double OffsetMm);
public sealed record StationPropState(double Door, int Status);
public sealed record EnergyPropState(bool Custom, int Stage, int Action, bool Waiting, int Progress, int Center, int[] Blades);
public sealed record OutpostPropState(int Hp, int Color, bool Spinning, bool Reverse, double Angle = 0, double AngularSpeed = 0);
public sealed record CorePropState(int Level, int Stage, int Target, double Residual, int[] Color, int[] Mode, double[] Pose, double[] Tracks, double[]? JointDegrees = null);

public sealed record GpuAdapterDetail(
    int Index,
    string Name,
    string Type,
    long VramMb,
    bool HwRtCapable)
{
    public string FormatDropdownLabel() =>
        $"{Name} ({L.Get(HwRtCapable ? "gpu.hardware" : "gpu.raster")})";

    public static IReadOnlyList<string> BuildDropdownLabels(
        IReadOnlyList<GpuAdapterDetail> details,
        IReadOnlyList<string> fallbackNames,
        string fallbackRenderer,
        bool fallbackHwRt)
    {
        if (details.Count > 0)
            return details.Select(d => d.FormatDropdownLabel()).ToList();

        if (fallbackNames.Count == 1)
            return [$"{fallbackNames[0]} ({L.Get(fallbackHwRt ? "gpu.hardware" : "gpu.raster")})"];

        if (fallbackNames.Count > 1)
            return fallbackNames.ToList();

        if (!string.IsNullOrWhiteSpace(fallbackRenderer) && fallbackRenderer != L.Get("environmentProbe.Detecting"))
            return [$"{fallbackRenderer} ({L.Get(fallbackHwRt ? "gpu.hardware" : "gpu.raster")})"];

        return [string.IsNullOrWhiteSpace(fallbackRenderer) ? L.Get("environmentProbe.Detecting") : fallbackRenderer];
    }
}
