using SimMaster.Engine.Services;
using Xunit;

namespace SimMaster.Engine.Tests;

internal sealed class StagedMcuFactAttribute : FactAttribute
{
    public StagedMcuFactAttribute(params string[] required)
    {
        var staged = TestPaths.StagedRuntimes();
        foreach (var name in required)
        {
            if (staged.Find(name) is not null) continue;
            Skip = $"Live test requires the staged {name} runtime.";
            break;
        }
    }
}

internal static class TestPaths
{
    public static McuRuntimeCatalog StagedRuntimes() =>
        new(new EngineCliOptions(), AppContext.BaseDirectory, FindRepoRoot());

    // Windows requires readers to share the write access already held by the live logger.
    public static IEnumerable<string> ReadActiveLog(string path)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        using var reader = new StreamReader(stream);
        while (reader.ReadLine() is { } line) yield return line;
    }

    public static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (Directory.Exists(Path.Combine(dir.FullName, "backend"))
                && Directory.Exists(Path.Combine(dir.FullName, "proto")))
            {
                return dir.FullName;
            }
            dir = dir.Parent;
        }
        return Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", ".."));
    }
}
