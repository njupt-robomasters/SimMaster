using System.Runtime.InteropServices;
using SimMaster.Core.Platform;

namespace SimMaster.Engine.Services;

/// <summary>Only host-discovered runtimes are selectable over WS. Never execute a client-supplied path.</summary>
internal sealed class McuRuntimeCatalog
{
    private readonly Dictionary<string, string> directories = new(StringComparer.Ordinal);
    public IReadOnlyList<string> Available { get; }
    public string? Default => Available.FirstOrDefault();
    public bool CanUseOpenOcd { get; }
    public string? Find(string? backend) => backend == null ? null : directories.GetValueOrDefault(backend);

    public McuRuntimeCatalog(EngineCliOptions options, string appRoot, string? repoRoot)
    {
        var standalone = EnginePackage.IsStandalone(appRoot);
        var packaged = standalone || Directory.Exists(Path.Combine(appRoot, "runtime", "engine"));
        Add("qemu", "qemu-system-arm", options.QemuDir);
        Add("renode", "renode", options.RenodeDir);
        Available = directories.Keys.ToArray();
        CanUseOpenOcd = Available.Count > 0 &&
            McuHilBridgeSupport.ResolveOpenOcdLaunchTarget(standalone ? appRoot : AppContext.BaseDirectory).FileName != null;

        void Add(string id, string executable, string? explicitDir)
        {
            var candidates = new List<string> { Path.Combine(appRoot, "runtime", id) };
            if (!packaged && !string.IsNullOrWhiteSpace(repoRoot))
            {
                var rid = RuntimeInformation.RuntimeIdentifier;
                candidates.Add(Path.Combine(repoRoot, "build", "backend", rid, "publish", "runtime", id));
                candidates.Add(Path.Combine(repoRoot, "build", id, rid));
                candidates.Add(Path.Combine(repoRoot, "tools", PlatformServices.Name, id));
            }
            // A bad explicit override must never fall through into another checkout.
            if (!string.IsNullOrWhiteSpace(explicitDir)) candidates = [explicitDir];
            foreach (var path in candidates)
            {
                if (!File.Exists(Path.Combine(path, PlatformServices.Executable(executable)))) continue;
                if (id == "renode" && (!File.Exists(Path.Combine(path, "SimMaster.RenodePlugins.dll")) ||
                    !Directory.EnumerateFiles(path, "*.repl").Any())) continue;
                directories.Add(id, Path.GetFullPath(path));
                break;
            }
        }
    }
}
