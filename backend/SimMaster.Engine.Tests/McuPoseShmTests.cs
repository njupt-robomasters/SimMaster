using System.IO.MemoryMappedFiles;
using System.Numerics;
using System.Runtime.InteropServices;
using SimMaster.Core;
using SimMaster.Physics;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class McuPoseShmTests
{
    private static MemoryMappedFile Open(string name) => OperatingSystem.IsWindows()
        ? MemoryMappedFile.OpenExisting(name, MemoryMappedFileRights.Read)
        : MemoryMappedFile.CreateFromFile(Path.Combine(Path.GetTempPath(), name),
            FileMode.Open, null, 0, MemoryMappedFileAccess.Read);

    [Fact]
    public void HardwareStepPublishesAlignedSlotsAndReleasesMapping()
    {
        string name;
        using (var world = MujocoArenaPhysicsWorld.CreateFlatForTests())
        {
            world.EnablePoseShm();
            var descriptor = Assert.IsType<McuPoseShmDescriptor>(world.PoseShm);
            name = descriptor.Name;
            Assert.Equal(world.Package.SyncJoints, descriptor.Joints);
            using var map = Open(name);
            using var view = map.CreateViewAccessor(0, 832, MemoryMappedFileAccess.Read);
            Assert.Equal(0x31504d53, view.ReadInt32(0));
            Assert.Equal(1, view.ReadInt32(4));
            Assert.Equal(384, Marshal.SizeOf<McuPoseSlot>());
            Assert.Equal(384, view.ReadInt32(8));
            Assert.Equal(descriptor.Joints.Length, view.ReadInt32(12));
            var epoch = world.CapturePublishedPose().SimTimeSec;
            for (int i = 1; i <= 4; i++)
            {
                world.StepHardware(world.ActiveSlot, [], epoch, 1000 * i);
                var expected = world.CapturePublishedPose();
                Assert.Equal(i, view.ReadInt32(28));
                Assert.Equal(i, view.ReadInt64(32));
                int offset = 64 + (i & 1) * 384;
                Assert.Equal(expected.SimTimeSec, view.ReadDouble(offset));
                Assert.Equal(1000 * i, view.ReadInt64(offset + 8));
                Assert.Equal(expected.RobotId, view.ReadInt32(offset + 16));
                Assert.Equal(expected.IsGrounded, view.ReadUInt32(offset + 20) == 1);
                Assert.Equal(expected.LinearVelocityMj.X, view.ReadSingle(offset + 52));
                Assert.Equal(expected.AngularVelocityMj.Z, view.ReadSingle(offset + 72));
                Assert.Equal(expected.GimbalWorldYawRad, view.ReadSingle(offset + 76));
                Assert.Equal(expected.GimbalPitchRad, view.ReadSingle(offset + 80));
                for (int j = 0; j < descriptor.Joints.Length; j++)
                    Assert.Equal(expected.Joints[descriptor.Joints[j]], view.ReadDouble(offset + 88 + 8 * j));
            }
        }
        if (OperatingSystem.IsWindows()) Assert.Throws<FileNotFoundException>(() => Open(name));
        else Assert.False(File.Exists(Path.Combine(Path.GetTempPath(), name)));
    }

    [Fact]
    public async Task ConcurrentReaderNeverAcceptsMixedSlots()
    {
        using var writer = new McuPoseShm([]);
        using var map = Open(writer.Descriptor.Name);
        using var view = map.CreateViewAccessor(0, McuPoseShm.Bytes, MemoryMappedFileAccess.Read);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var producer = Task.Run(() =>
        {
            for (int i = 1; !stop.IsCancellationRequested; i++)
            {
                writer.Publish(new McuPoseSlot { RobotId = i, Position = new Vector3(i), GimbalPitchRad = -i });
                if ((i & 255) == 0) Thread.Yield();
            }
        });
        int accepted = 0;
        long last = 0;
        try
        {
            while (!stop.IsCancellationRequested && accepted < 500)
            {
                long seq = view.ReadInt64(32);
                if (seq <= last || view.ReadInt32(28) != (int)seq) continue;
                Thread.MemoryBarrier();
                view.Read(64 + (seq & 1) * 384, out McuPoseSlot slot);
                Thread.MemoryBarrier();
                if (view.ReadInt64(32) != seq || view.ReadInt32(28) != (int)seq) continue;
                Assert.Equal(seq, slot.RobotId);
                Assert.Equal(new Vector3(seq), slot.Position);
                Assert.Equal(-(float)seq, slot.GimbalPitchRad);
                last = seq;
                accepted++;
            }
        }
        finally { stop.Cancel(); await producer; }
        Assert.Equal(500, accepted);
    }
}
