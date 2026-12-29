using SimMaster.Core;
using SimMaster.Engine.Protocol;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class RollingLoggerTests
{
    [Fact]
    public void AppendOnlyHeaderContainsBuildAndCarriesActualDriverAcrossRotation()
    {
        var dir = Path.Combine(TestPaths.FindRepoRoot(), "tmp", "rolling-logger", Guid.NewGuid().ToString("N"));
        try
        {
            using (var logger = new RollingLogger(dir, maxFileBytes: 1024))
            {
                logger.Info("BOOT", "first record");
                var header = TestPaths.ReadActiveLog(Directory.GetFiles(dir).Single()).First();
                Assert.DoesNotContain("pending", header);
                Assert.DoesNotContain("        ", header);
                Assert.Contains("version=" + EngineProtocolConstants.EngineVersion, header);
                logger.SetGraphicsInfo("测试图形设备", "Metal");
                logger.SetGraphicsInfo("测试图形设备", "Metal");
                var original = TestPaths.ReadActiveLog(Directory.GetFiles(dir).Single()).ToArray();
                Assert.Equal(header, original[0]);
                Assert.Single(original, line => line.Contains("gpu=测试图形设备 driver=Metal"));
                logger.Info("APP", new string('x', 1024));
            }
            var files = Directory.GetFiles(dir);
            Assert.Equal(2, files.Length);
            Assert.All(files, file => Assert.Contains("gpu=测试图形设备 driver=Metal", File.ReadAllText(file)));
        }
        finally { if (Directory.Exists(dir)) Directory.Delete(dir, true); }
    }
}
