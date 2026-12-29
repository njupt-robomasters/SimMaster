using System.Text;
using SimMaster.Core.Platform;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class ChildProcessOutputTests
{
    [Fact]
    public async Task SynchronousHandlesDrainIndependentlyOfTheAcceptThreadPool()
    {
        string root = Path.Combine(TestPaths.FindRepoRoot(), "tmp", $"log-io-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        try
        {
            var readers = Enumerable.Range(0, 4).Select(async i =>
            {
                string path = Path.Combine(root, $"{i}.txt");
                string last = new string('板', 5000) + i;
                File.WriteAllText(path, $"ready\r\n\n{last}");
                using var file = File.OpenRead(path);
                Assert.False(file.IsAsync);
                var lines = new List<string>();
                await ChildProcessGuard.DrainLinesAsync(new StreamReader(file), line =>
                {
                    Assert.False(Thread.CurrentThread.IsThreadPoolThread);
                    lines.Add(line);
                });
                Assert.False(file.CanRead);
                Assert.Equal(new[] { "ready", "", last }, lines);
            });
            await Task.WhenAll(readers).WaitAsync(TimeSpan.FromSeconds(5));
        }
        finally { Directory.Delete(root, recursive: true); }
    }

    [Fact]
    public async Task AsyncStreamPreservesOrderAndFinalLineAtEof()
    {
        var lines = new List<string>();
        using var stream = new MemoryStream(Encoding.UTF8.GetBytes("first\rsecond\n末行"));
        await ChildProcessGuard.DrainLinesAsync(new StreamReader(stream), lines.Add);
        Assert.Equal(new[] { "first", "second", "末行" }, lines);
        Assert.False(stream.CanRead);
    }
}
