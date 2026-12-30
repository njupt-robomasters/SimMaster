using System.Text.Json;
using SimMaster.Core;
using SimMaster.Engine.Protocol;

namespace SimMaster.Engine.Services;

/// <summary>Use the same graphics API and hardware identity for discovery and device creation.</summary>
internal static class GpuEnumerator
{
    public static IReadOnlyList<GpuAdapterInfoDto> Enumerate(IReadOnlyList<RenderAdapterDetailDto> adapters) =>
        adapters.Select(d => new GpuAdapterInfoDto(
            d.Id, d.Name, d.VendorId switch
            {
                0x10de => "NVIDIA", 0x1002 or 0x1022 => "AMD", 0x8086 => "Intel", 0x106b => "Apple", _ => "Unknown",
            }, d.Type, HwRtCapable: d.HwRtCapable)).ToArray();

    internal static async Task<IReadOnlyList<RenderAdapterDetailDto>> ProbeAsync(string executable, RollingLogger logger,
        RollingLogBuffer logs, CancellationToken ct)
    {
        var output = await RenderChild.ListAdaptersAsync(executable, logger, logs, ct).ConfigureAwait(false);
        var list = output.Split('\n').LastOrDefault(line => line.StartsWith("[{", StringComparison.Ordinal) || line == "[]");
        if (list is null) throw new InvalidDataException("Invalid render adapter discovery response");
        return JsonSerializer.Deserialize<RenderAdapterDetailDto[]>(list, EngineJson.Options)
            ?? throw new InvalidDataException("Missing render adapter list");
    }
}
