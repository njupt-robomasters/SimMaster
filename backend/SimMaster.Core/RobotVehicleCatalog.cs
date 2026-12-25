using System.Runtime.CompilerServices;
using L = SimMaster.Core.LocalizationService;

namespace SimMaster.Core;

public sealed record RobotVehiclePackage(RobotPackageDescriptor Descriptor)
{
    public string Id => Descriptor.ProfileId;
    public string DisplayName => Descriptor.DisplayName;
    public string ChassisSummary => L.Get(Descriptor.ChassisSummaryKey);
    public IReadOnlyList<McuBoardSpec> Boards => Descriptor.Boards;
    public override string ToString() => DisplayName;
}

public sealed record RobotPackageDiagnostic(string Path, string Message);

/// <summary>One immutable scan per asset context. Overrides shadow complete packages, never individual files.</summary>
public sealed class RobotVehicleCatalog
{
    public const string DefaultPackageId = "wheel_leg";
    public const string TunnelPackageId = "tunnel_sentry";
    private static readonly ConditionalWeakTable<AssetSlotPaths, RobotVehicleCatalog> Catalogs = new();
    private static readonly Lazy<RobotVehicleCatalog> Current = new(() => For(AssetSlotLocator.Discover()));
    private readonly Dictionary<string, RobotVehiclePackage> _byId = new(StringComparer.OrdinalIgnoreCase);
    public IReadOnlyList<RobotVehiclePackage> Vehicles { get; }
    public IReadOnlyList<RobotPackageDiagnostic> Errors { get; }

    public static IReadOnlyList<RobotVehiclePackage> Packages => Current.Value.Vehicles;
    public static IReadOnlyList<RobotPackageDiagnostic> Diagnostics => Current.Value.Errors;
    public static RobotVehicleCatalog For(AssetSlotPaths assets) => Catalogs.GetValue(assets, paths => new(paths));
    public static RobotVehiclePackage Resolve(string? id) => Current.Value.Get(id);
    public static RobotVehiclePackage? Find(string id) => Current.Value._byId.GetValueOrDefault(id);
    public static string BoardDisplayName(string boardId, string? profileId = null)
    {
        var boards = profileId is null ? Packages.SelectMany(p => p.Boards) : Find(profileId)?.Boards ?? [];
        return boards.FirstOrDefault(b => b.Id.Equals(boardId, StringComparison.OrdinalIgnoreCase))?.DisplayName ?? boardId;
    }

    public RobotVehiclePackage Get(string? profileId)
    {
        var id = string.IsNullOrWhiteSpace(profileId) ? DefaultPackageId : profileId;
        if (_byId.TryGetValue(id, out var package)) return package;
        var issue = Errors.FirstOrDefault(d => string.Equals(Path.GetFileName(Path.GetDirectoryName(d.Path)), id,
            StringComparison.OrdinalIgnoreCase));
        throw new InvalidDataException(issue?.Message ?? $"Unknown robot profileId '{id}'. Expected robots/{id}/robot.json.");
    }

    public RobotVehicleCatalog(AssetSlotPaths assets)
    {
        var errors = new List<RobotPackageDiagnostic>();
        var roots = assets.RobotRoots.AsEnumerable();
        if (assets.AssetsRootDir is { } root) roots = roots.Prepend(Path.Combine(root, "robots"));
        foreach (var directory in roots.Distinct())
        {
            if (!Directory.Exists(directory)) continue;
            try
            {
                var local = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var folder in Directory.EnumerateDirectories(directory).Order(StringComparer.Ordinal))
                {
                    var file = Path.Combine(folder, "robot.json");
                    if (!File.Exists(file)) continue;
                    var id = Path.GetFileName(folder);
                    if (!local.Add(id))
                    {
                        errors.Add(new(file, $"Duplicate robot profileId '{id}' in {directory}"));
                        continue;
                    }
                    if (_byId.ContainsKey(id)) continue;
                    try
                    {
                        var descriptor = RobotPackageValidator.Load(file);
                        _byId.Add(descriptor.ProfileId, new(descriptor));
                    }
                    catch (InvalidDataException error)
                    {
                        errors.Add(new(file, error.Message));
                    }
                }
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                errors.Add(new(directory, $"Cannot enumerate robot packages in {directory}: {error.Message}"));
            }
        }
        if (_byId.Count == 0 && errors.Count == 0)
            _byId.Add(DefaultPackageId, new(RobotPackageDescriptor.DefaultWheelLeg));
        Vehicles = _byId.Values.OrderBy(p => p.Descriptor.SortOrder).ThenBy(p => p.Id, StringComparer.Ordinal).ToArray();
        Errors = errors;
    }
}
