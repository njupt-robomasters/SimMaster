using System.Text.Json;
using System.Text.Json.Nodes;
using SimMaster.Core;

namespace SimMaster.Mcu;

/// <summary>Compile the per-board QEMU manifest once, before the child process or Wire maps exist.</summary>
internal sealed record QemuBoardConfiguration(McuBoard Board, byte[] Manifest)
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    internal static QemuBoardConfiguration Create(McuBoard board)
    {
        var binding = board.Ecu?.Boards.Single(b => b.BoardId == board.BoardId);
        using var source = board.Profile.OpenManifest();
        var root = JsonNode.Parse(source)!.AsObject();
        var devices = root["peripherals"]!.AsArray();
        var byName = new Dictionary<string, JsonObject>(StringComparer.OrdinalIgnoreCase);
        foreach (var device in devices.ToArray())
        {
            var spec = device!.AsObject();
            if (spec["renodeOnly"]?.GetValue<bool>() == true)
            {
                devices.Remove(spec);
                continue;
            }
            spec.Remove("renode");
            byName.Add(spec["name"]!.GetValue<string>(), spec);
        }

        if (binding?.Peripherals is { } overrides)
        {
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var (name, setting) in overrides)
            {
                if (setting is null || !seen.Add(name) || !byName.TryGetValue(name, out var device))
                    throw new InvalidDataException($"Invalid peripheral override '{board.BoardId}.{name}'.");
                device["enabled"] = setting.Enabled;
            }
        }

        if (!byName.Values.Any(d => d["kind"]!.GetValue<string>() == "nvic" && d["enabled"]!.GetValue<bool>()))
            throw new InvalidDataException($"Board '{board.BoardId}' requires the Cortex-M NVIC.");

        var whitelist = binding?.HighFreqTimerWhitelist ?? board.Profile.HighFreqTimerWhitelist;
        var timers = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var timer in whitelist)
        {
            if (string.IsNullOrWhiteSpace(timer) || !timers.Add(timer) || !byName.TryGetValue(timer, out var d) ||
                d["kind"]!.GetValue<string>() != "timer" || !d["enabled"]!.GetValue<bool>())
                throw new InvalidDataException($"Invalid high-frequency timer '{board.BoardId}.{timer}'.");
            d["highFreq"] = true;
        }
        root["highFreqTimerWhitelist"] = JsonSerializer.SerializeToNode(whitelist);

        // Preserve peripheral-specific fields for the machine loader. The resulting
        // port lists are also the only lists used to index the binary wire.
        var bytes = JsonSerializer.SerializeToUtf8Bytes(root);
        var profile = JsonSerializer.Deserialize<BoardProfile>(bytes, Json)!;
        if (board.Ecu is { } ecu)
        {
            var required = ecu.Actuators.Where(m => m.BoardId == board.BoardId).Select(m => m.CanBus)
                .Concat(binding!.SerialBindings.Where(p => p.Value == "VT13").Select(p => p.Key))
                .ToHashSet(StringComparer.OrdinalIgnoreCase);
            if (ecu.Referee.BoardId == board.BoardId) required.Add(ecu.Referee.Peripheral);
            if (ecu.SuperCap?.BoardId == board.BoardId) required.Add(ecu.SuperCap.CanBus);
            foreach (var d in profile.Peripherals)
                if (!d.Enabled && required.Contains(d.Name))
                    throw new InvalidDataException($"Disabled peripheral '{board.BoardId}.{d.Name}' is wired in ecu.json.");
        }
        var active = board with
        {
            Profile = profile,
            CdcEndpoints = profile.Peripherals.Any(d => d.Kind == "otg" && d.Enabled) ? board.CdcEndpoints : []
        };
        return new QemuBoardConfiguration(active, bytes);
    }
}
