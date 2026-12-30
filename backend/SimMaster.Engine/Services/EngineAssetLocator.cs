using SimMaster.Core;

namespace SimMaster.Engine.Services;

/// <summary>Compute, Sensors and Render resolve packages from the same validated asset view.</summary>
public static class EngineAssetLocator
{
    public static AssetSlotPaths DiscoverAssets(string? explicitAssetsDir) =>
        string.IsNullOrWhiteSpace(explicitAssetsDir) ? AssetSlotLocator.Discover() : BuildAssetSlotPaths(explicitAssetsDir);

    public static AssetSlotPaths BuildAssetSlotPaths(string assetsRootDir) => AssetSlotLocator.FromRoot(assetsRootDir);

    public static IReadOnlyList<RobotPackageDescriptor> EnumerateRobotDescriptors(AssetSlotPaths assets) =>
        RobotVehicleCatalog.For(assets).Vehicles.Select(v => v.Descriptor).ToArray();

    public static string ResolveDefaultProfileId(AssetSlotPaths assets) =>
        RobotVehicleCatalog.For(assets).Vehicles.FirstOrDefault()?.Id ?? RobotVehicleCatalog.DefaultPackageId;

    public static RobotPackageDescriptor ResolveRobotDescriptor(AssetSlotPaths assets, string? profileId)
    {
        var resolvedId = string.IsNullOrWhiteSpace(profileId) ? ResolveDefaultProfileId(assets) : profileId.Trim();
        return RobotVehicleCatalog.For(assets).Get(resolvedId).Descriptor;
    }
}
