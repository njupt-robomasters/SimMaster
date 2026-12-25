using L = SimMaster.Core.LocalizationService;
using System.Text.Json;

namespace SimMaster.Core;

public sealed record ArenaOptionMeta(string Id, string Cn, string En, bool Enabled, string? AssetPath);

public sealed record ChoiceOptionMeta(string Value, string Cn, string En, bool RequiresHwRt = false, bool Hidden = false);

public sealed record RenderOptionItemMeta(
    string Key,
    string Type,
    string Cn,
    string En,
    string TooltipCn,
    string TooltipEn,
    double Min,
    double Max,
    double Step,
    string? Format,
    string? DefaultString,
    double? DefaultNumber,
    bool? DefaultBool,
    string? DisabledWhen,
    string? DisabledLabelCn,
    string? HwRtTakeoverLabelCn,
    IReadOnlyList<ChoiceOptionMeta> Choices);

public sealed record DetailGroupMeta(string Id, string Cn, string En, IReadOnlyList<RenderOptionItemMeta> Items);

public sealed record DetailSectionMeta(string Key, string Cn, string En, IReadOnlyList<DetailGroupMeta> Groups);

public sealed record PropTabMeta(string Id, string Cn, string En, int CameraPreset);

public sealed class RenderOptionsSchema
{
    public int SchemaVersion { get; init; } = 2;
    public IReadOnlyList<ArenaOptionMeta> Arenas { get; init; } = [];
    public IReadOnlyList<ChoiceOptionMeta> Venues { get; init; } = [];
    public IReadOnlyList<string> QuickPopoverKeys { get; init; } = [];
    public IReadOnlyDictionary<string, RenderOptionItemMeta> TopLevel { get; init; } = new Dictionary<string, RenderOptionItemMeta>();
    public IReadOnlyDictionary<string, DetailSectionMeta> DetailSections { get; init; } = new Dictionary<string, DetailSectionMeta>();
    public IReadOnlyList<PropTabMeta> PropTabs { get; init; } = [];
    public IReadOnlyList<int> LogMaxTotalMbOptions { get; init; } = [50, 200, 500, 1024, 0];

    public RenderOptionItemMeta? FindOption(string key)
    {
        if (TopLevel.TryGetValue(key, out var top)) return top;
        foreach (var sec in DetailSections.Values)
            foreach (var grp in sec.Groups)
                foreach (var item in grp.Items)
                    if (string.Equals(item.Key, key, StringComparison.Ordinal)) return item;
        return null;
    }

    public static RenderOptionsSchema LoadOrFallback(string? arenaManifestPath = null)
    {
        using var source = typeof(RenderOptionsSchema).Assembly.GetManifestResourceStream("SimMaster.render_settings.json");
        if (source is null) return CreateBuiltInFallback();
        try
        {
            using var schema = JsonDocument.Parse(source);
            using var manifest = ReadManifest(arenaManifestPath);
            return Parse(schema.RootElement, L.Chinese, L.English, manifest?.RootElement);
        }
        catch (JsonException ex)
        {
            Console.Error.WriteLine($"[Warn][Render] Invalid render settings: {ex.Message}");
            return CreateBuiltInFallback();
        }
    }

    private static JsonDocument? ReadManifest(string? path)
    {
        if (!File.Exists(path)) return null;
        try
        {
            using var stream = File.OpenRead(path);
            var manifest = JsonDocument.Parse(stream);
            if (manifest.RootElement.ValueKind == JsonValueKind.Object) return manifest;
            manifest.Dispose();
        }
        catch (Exception error) when (error is JsonException or IOException or UnauthorizedAccessException)
        {
            Console.Error.WriteLine($"[Warn][Assets] {path}: {error.Message}");
        }
        return null;
    }

    public static RenderOptionsSchema Parse(
        JsonElement root,
        IReadOnlyDictionary<string, string>? zh = null,
        IReadOnlyDictionary<string, string>? en = null,
        JsonElement? arenaManifestRoot = null)
    {
        var zhMap = zh ?? new Dictionary<string, string>();
        var enMap = en ?? new Dictionary<string, string>();

        static string Str(JsonElement el, string k, string def = "") =>
            el.TryGetProperty(k, out var p) && p.ValueKind == JsonValueKind.String ? (p.GetString() ?? def) : def;
        static double Dbl(JsonElement el, string k, double def = 0) =>
            el.TryGetProperty(k, out var p) && p.TryGetDouble(out var v) ? v : def;
        static bool Bool(JsonElement el, string k, bool def = false) =>
            el.TryGetProperty(k, out var p) && (p.ValueKind == JsonValueKind.True || p.ValueKind == JsonValueKind.False) ? p.GetBoolean() : def;

        (string Cn, string En) ResolveText(JsonElement el, string keyField, string fallback = "")
        {
            var key = Str(el, keyField);
            var cn = zhMap.GetValueOrDefault(key, fallback);
            var english = enMap.GetValueOrDefault(key, fallback.Length == 0 ? cn : fallback);
            return (cn.Length == 0 ? english : cn, english);
        }

        List<ChoiceOptionMeta> ParseChoices(JsonElement el)
        {
            var list = new List<ChoiceOptionMeta>();
            if (!el.TryGetProperty("choices", out var arr) || arr.ValueKind != JsonValueKind.Array) return list;
            foreach (var ch in arr.EnumerateArray())
            {
                var val = ch.TryGetProperty("value", out var vp)
                    ? (vp.ValueKind == JsonValueKind.String ? vp.GetString() ?? "" : vp.ToString())
                    : "";
                var (cn, enStr) = ResolveText(ch, "labelKey", val);
                list.Add(new ChoiceOptionMeta(
                    Value: val,
                    Cn: cn,
                    En: enStr,
                    RequiresHwRt: Bool(ch, "requiresHwRt"),
                    Hidden: Bool(ch, "hidden")));
            }
            return list;
        }

        RenderOptionItemMeta ParseItem(string key, JsonElement el)
        {
            string? defStr = null;
            double? defNum = null;
            bool? defBool = null;
            if (el.TryGetProperty("default", out var dp))
            {
                if (dp.ValueKind == JsonValueKind.String) defStr = dp.GetString();
                else if (dp.ValueKind == JsonValueKind.Number && dp.TryGetDouble(out var dv)) defNum = dv;
                else if (dp.ValueKind is JsonValueKind.True or JsonValueKind.False) defBool = dp.GetBoolean();
            }
            var (cn, enStr) = ResolveText(el, "labelKey", key);
            var (tipCn, tipEn) = ResolveText(el, "tooltipKey");
            var disCn = zhMap.GetValueOrDefault(Str(el, "disabledLabelKey"));
            var hwRtLabel = zhMap.GetValueOrDefault(Str(el, "hwRtLabelKey"));

            return new RenderOptionItemMeta(
                Key: key,
                Type: Str(el, "type", "enum"),
                Cn: cn,
                En: enStr,
                TooltipCn: tipCn,
                TooltipEn: tipEn,
                Min: Dbl(el, "min"),
                Max: Dbl(el, "max", 1),
                Step: Dbl(el, "step", 1),
                Format: el.TryGetProperty("format", out var fp) && fp.ValueKind == JsonValueKind.String ? fp.GetString() : null,
                DefaultString: defStr,
                DefaultNumber: defNum,
                DefaultBool: defBool,
                DisabledWhen: el.TryGetProperty("disabledWhen", out var dw) && dw.ValueKind == JsonValueKind.String ? dw.GetString() : null,
                DisabledLabelCn: disCn,
                HwRtTakeoverLabelCn: hwRtLabel,
                Choices: ParseChoices(el));
        }

        var arenas = new List<ArenaOptionMeta>();
        var arenaSource = arenaManifestRoot.HasValue && arenaManifestRoot.Value.TryGetProperty("arenas", out _)
            ? arenaManifestRoot.Value
            : root;
        if (arenaSource.TryGetProperty("arenas", out var ar) && ar.ValueKind == JsonValueKind.Array)
        {
            foreach (var a in ar.EnumerateArray())
            {
                var id = Str(a, "id");
                var (cn, enStr) = ResolveText(a, "labelKey", id);
                arenas.Add(new ArenaOptionMeta(
                    Id: id,
                    Cn: cn,
                    En: enStr,
                    Enabled: Bool(a, "enabled", false),
                    AssetPath: a.TryGetProperty("assetPath", out var ap) && ap.ValueKind == JsonValueKind.String ? ap.GetString() : null));
            }
        }

        var venues = new List<ChoiceOptionMeta>();
        var venueSource = arenaManifestRoot.HasValue && arenaManifestRoot.Value.TryGetProperty("venues", out _)
            ? arenaManifestRoot.Value
            : root;
        if (venueSource.TryGetProperty("venues", out var vn) && vn.ValueKind == JsonValueKind.Array)
        {
            foreach (var v in vn.EnumerateArray())
            {
                var id = Str(v, "id");
                var (cn, enStr) = ResolveText(v, "labelKey", id);
                venues.Add(new ChoiceOptionMeta(id, cn, enStr));
            }
        }

        var quickKeys = new List<string>();
        if (root.TryGetProperty("quickPopoverKeys", out var qk) && qk.ValueKind == JsonValueKind.Array)
        {
            foreach (var k in qk.EnumerateArray())
                if (k.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(k.GetString()))
                    quickKeys.Add(k.GetString()!);
        }

        var topLevel = new Dictionary<string, RenderOptionItemMeta>(StringComparer.Ordinal);
        if (root.TryGetProperty("topLevel", out var tl))
        {
            if (tl.ValueKind == JsonValueKind.Array)
            {
                foreach (var it in tl.EnumerateArray())
                {
                    var key = Str(it, "key");
                    if (!string.IsNullOrWhiteSpace(key)) topLevel[key] = ParseItem(key, it);
                }
            }
            else if (tl.ValueKind == JsonValueKind.Object)
            {
                foreach (var prop in tl.EnumerateObject())
                    topLevel[prop.Name] = ParseItem(prop.Name, prop.Value);
            }
        }

        var sections = new Dictionary<string, DetailSectionMeta>(StringComparer.Ordinal);
        if (root.TryGetProperty("detailSections", out var ds))
        {
            DetailSectionMeta ParseSection(string id, JsonElement secEl)
            {
                var groups = new List<DetailGroupMeta>();
                if (secEl.TryGetProperty("groups", out var ga) && ga.ValueKind == JsonValueKind.Array)
                {
                    foreach (var g in ga.EnumerateArray())
                    {
                        var items = new List<RenderOptionItemMeta>();
                        if (g.TryGetProperty("items", out var ia) && ia.ValueKind == JsonValueKind.Array)
                        {
                            foreach (var it in ia.EnumerateArray())
                                items.Add(ParseItem(Str(it, "key"), it));
                        }
                        var (gCn, gEn) = ResolveText(g, "labelKey", "");
                        groups.Add(new DetailGroupMeta(Str(g, "id"), gCn, gEn, items));
                    }
                }
                var (sCn, sEn) = ResolveText(secEl, "labelKey", id);
                return new DetailSectionMeta(id, sCn, sEn, groups);
            }

            if (ds.ValueKind == JsonValueKind.Array)
            {
                foreach (var secEl in ds.EnumerateArray())
                {
                    var id = Str(secEl, "id");
                    if (!string.IsNullOrWhiteSpace(id)) sections[id] = ParseSection(id, secEl);
                }
            }
            else if (ds.ValueKind == JsonValueKind.Object)
            {
                foreach (var secProp in ds.EnumerateObject())
                    sections[secProp.Name] = ParseSection(secProp.Name, secProp.Value);
            }
        }

        var propTabs = new List<PropTabMeta>();
        if (root.TryGetProperty("props", out var pr) && pr.TryGetProperty("tabs", out var ta) && ta.ValueKind == JsonValueKind.Array)
        {
            var idx = 0;
            foreach (var t in ta.EnumerateArray())
            {
                var id = Str(t, "id");
                var (cn, enStr) = ResolveText(t, "labelKey", id);
                propTabs.Add(new PropTabMeta(id, cn, enStr, (int)Dbl(t, "cameraPreset", 4 + idx)));
                idx++;
            }
        }

        var logCaps = new List<int>();
        if (root.TryGetProperty("logMaxTotalMbOptions", out var lc) && lc.ValueKind == JsonValueKind.Array)
        {
            foreach (var c in lc.EnumerateArray())
                if (c.TryGetInt32(out var mb) && mb >= 0) logCaps.Add(mb);
        }

        if (arenas.Count == 0 || venues.Count == 0)
        {
            var fallback = CreateBuiltInFallback();
            if (arenas.Count == 0) arenas.AddRange(fallback.Arenas);
            if (venues.Count == 0) venues.AddRange(fallback.Venues);
        }
        return new RenderOptionsSchema
        {
            SchemaVersion = root.TryGetProperty("schemaVersion", out var sv) && sv.TryGetInt32(out var ver) ? ver : 2,
            Arenas = arenas,
            Venues = venues,
            QuickPopoverKeys = quickKeys,
            TopLevel = topLevel,
            DetailSections = sections,
            PropTabs = propTabs,
            LogMaxTotalMbOptions = logCaps.Count > 0 ? logCaps : [50, 200, 500, 1024, 0]
        };
    }

    private static RenderOptionsSchema CreateBuiltInFallback() => new()
    {
        SchemaVersion = 2,
        Arenas =
        [
            new("rmuc2027_7v7", "RMUC 2027 7V7", "RMUC 2027 7V7", true, "arenas/rmuc2027_7v7/field.glb"),
            new("rmul2027_3v3", "RMUL 2027 3V3", "RMUL 2027 3V3", true, "arenas/rmul2027_3v3/field.glb"),
            new("rmul2027_1v1", "RMUL 2027 1V1", "RMUL 2027 1V1", true, "arenas/rmul2027_1v1/field.glb"),
            new("lab_flat", L.Chinese["arenaModels.FlatArena"], "Flat Lab", true, "arenas/lab_flat/field.glb")
        ],
        Venues = [new("default_studio", L.Chinese["renderOptionsSchema.Stadium"], "Stadium"), new("none", L.Chinese["renderOptionsSchema.NoStadium"], "Field only")],
        QuickPopoverKeys = ["device", "qualityPreset", "rayTracing", "imagingPreset", "targetFps", "vsync"],
        PropTabs =
        [
            new("base", L.Chinese["renderOptionsSchema.Base"], "Base", 4),
            new("station", L.Chinese["renderOptionsSchema.DartStation"], "Station", 5),
            new("energy", L.Chinese["renderOptionsSchema.PowerRune"], "Energy", 6),
            new("outpost", L.Chinese["renderOptionsSchema.Outpost"], "Outpost", 7),
            new("core", L.Chinese["renderOptionsSchema.TechCore"], "Core", 8)
        ],
        LogMaxTotalMbOptions = [50, 200, 500, 1024, 0]
    };
}
