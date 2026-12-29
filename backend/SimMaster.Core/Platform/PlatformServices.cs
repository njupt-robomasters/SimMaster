namespace SimMaster.Core.Platform;

/// <summary>
/// Single OS dispatch point for SimMaster's cross-platform native abstraction layer.
/// </summary>
public static class PlatformServices
{
    private static readonly Lazy<IPlatformServices> Instance = new(CreatePlatformServices);

    public static IPlatformServices Current => Instance.Value;

    public static string Name => OperatingSystem.IsWindows() ? "windows" : OperatingSystem.IsMacOS() ? "macos" : "linux";
    public static bool SupportsNativeRender => OperatingSystem.IsWindows() || OperatingSystem.IsLinux() ||
        (OperatingSystem.IsMacOSVersionAtLeast(14) &&
         System.Runtime.InteropServices.RuntimeInformation.ProcessArchitecture == System.Runtime.InteropServices.Architecture.Arm64);
    public static string LibraryPlatform => OperatingSystem.IsWindows() ? "win" : Name;
    public static StringComparer PathComparer => OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;
    public static string Executable(string name) => OperatingSystem.IsWindows() ? name + ".exe" : name;

    public static string[] LibraryNames(string name, string version) => OperatingSystem.IsWindows()
        ? [name + ".dll"]
        : OperatingSystem.IsMacOS() ? [$"lib{name}.dylib"] : [$"lib{name}.so.{version}", $"lib{name}.so"];

    public static void EnableUdpPortSharing(System.Net.Sockets.Socket socket)
    {
        if (OperatingSystem.IsWindows()) socket.ExclusiveAddressUse = false;
        socket.SetSocketOption(System.Net.Sockets.SocketOptionLevel.Socket, System.Net.Sockets.SocketOptionName.ReuseAddress, true);
    }

    private static IPlatformServices CreatePlatformServices()
    {
        if (OperatingSystem.IsWindows())
            return new WindowsPlatformServices();
        if (OperatingSystem.IsMacOS())
            return new MacOsPlatformServices();
        return new LinuxPlatformServices();
    }

    public static string FormatWindowsVersion(string? product, string? displayVersion, string? buildNumber,
        int? revision, string architecture)
    {
        var name = string.IsNullOrWhiteSpace(product) ? "Windows" : product.Trim();
        var details = architecture;
        if (int.TryParse(buildNumber, out var build) && build > 0)
        {
            // Windows 11 still reports Windows 10 in ProductName. Keep server editions intact.
            if (build >= 10240 && !name.Contains("Server", StringComparison.OrdinalIgnoreCase))
                name = build >= 22000 ? "Windows 11" : "Windows 10";
            var version = revision is >= 0 ? $"{build}.{revision}" : build.ToString();
            details = $"{version}, {architecture}";
        }
        if (!string.IsNullOrWhiteSpace(displayVersion)) name += " " + displayVersion.Trim();
        return $"{name} ({details})";
    }

    internal static string CollapseSpaces(string text)
    {
        var sb = new System.Text.StringBuilder(text.Length);
        var prevSpace = false;
        foreach (var ch in text.Trim())
        {
            if (char.IsWhiteSpace(ch))
            {
                if (!prevSpace) sb.Append(' ');
                prevSpace = true;
            }
            else
            {
                sb.Append(ch);
                prevSpace = false;
            }
        }
        return sb.ToString();
    }
}
