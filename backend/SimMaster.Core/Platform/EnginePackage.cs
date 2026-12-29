namespace SimMaster.Core.Platform;

/// <summary>Paths shared by the standalone host and the IDE's native OpenOCD entry.</summary>
public static class EnginePackage
{
    // Desktop also has a manifest, but its engine lives below resources/runtime.
    public static bool IsStandalone(string root) =>
        File.Exists(Path.Combine(root, "package-manifest.json")) &&
        File.Exists(Path.Combine(root, "SimMaster.Engine.runtimeconfig.json"));

    public static string DefaultConfigDir(string root) =>
        IsStandalone(root) ? Path.Combine(root, "user_data") : root;

    // Existing desktop and explicit config directories contain a user_data child.
    // The standalone default is already that directory.
    public static string UserDataDir(string config)
    {
        var dir = new DirectoryInfo(config);
        return dir is { Name: "user_data", Parent: { } parent } && IsStandalone(parent.FullName)
            ? dir.FullName : Path.Combine(dir.FullName, "user_data");
    }
}
