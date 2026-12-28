using System.Diagnostics;
using System.Text;
using SimMaster.Core.Platform;
using SimMaster.Mcu;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class McuWireInputTests
{
    [Fact]
    public void ClassicalCanValuesOwnAllWireLengthsAndSurviveInputReuse()
    {
        var bytes = new byte[8];
        var frames = new List<CanFrame>();
        for (byte size = 0; size <= bytes.Length; size++)
        {
            Array.Fill(bytes, size);
            frames.Add(new(0x101, bytes.AsSpan(0, size), size % 2 != 0, size * 100));
        }
        Array.Clear(bytes);
        for (int i = 0; i < frames.Count; i++)
        {
            var frame = frames[i];
            Assert.Equal(i * 100L, frame.TimestampUs);
            Assert.Equal(i % 2 != 0, frame.Extended);
            Assert.Equal(Enumerable.Repeat((byte)i, i), frame.Data.ToArray());
        }
        Assert.Throws<ArgumentOutOfRangeException>(() => new CanFrame(0, new byte[9]));
    }

    private sealed class FragmentedStream(byte[] bytes, int chunk) : MemoryStream(bytes)
    {
        public int Reads { get; private set; }

        public override int Read(Span<byte> destination)
        {
            Reads++;
            return base.Read(destination[..Math.Min(destination.Length, chunk)]);
        }
    }

    [Theory]
    [InlineData(1)]
    [InlineData(13)]
    [InlineData(8192)]
    public void ReadsSplitOrCoalescedPacketsIncludingLargeUtf8Strings(int chunk)
    {
        using var bytes = new MemoryStream();
        using var writer = new BinaryWriter(bytes, Encoding.UTF8, true);
        writer.Write(7777);
        string large = new('测', 6000);
        string[] data = ["", "状态", new('界', 2700), large, "下一帧"];
        foreach (var s in data)
        {
            long start = bytes.Position;
            writer.Write(0);
            writer.Write((ushort)0xc0de);
            writer.Write(s);
            long end = bytes.Position;
            bytes.Position = start;
            writer.Write((int)(end - start) - 4);
            bytes.Position = end;
        }
        using var source = new FragmentedStream(bytes.ToArray(), chunk);
        var input = new WireInput(source);
        input.BeginFixed(4);
        Assert.Equal(7777, input.ReadInt32());
        foreach (var s in data)
        {
            input.BeginPacket();
            Assert.Equal(0xc0de, input.ReadUInt16());
            Assert.Equal(s, input.ReadString());
            input.Finish();
            if (chunk == 8192 && s == "状态") Assert.Equal(1, source.Reads);
        }
        Assert.Throws<EndOfStreamException>(input.BeginPacket);
    }

    [Fact]
    public void ATruncatedFieldCannotConsumeTheFollowingPacket()
    {
        using var stream = new MemoryStream([2, 0, 0, 0, 42, 0, 2, 0, 0, 0, 9, 0]);
        var input = new WireInput(stream);
        input.BeginPacket();
        Assert.Throws<InvalidDataException>(() => input.ReadUInt32());
        Assert.Throws<InvalidDataException>(() => input.ReadBytes(-1));
        Assert.Throws<InvalidDataException>(input.Finish);
        Assert.Throws<InvalidDataException>(input.BeginPacket);
        Assert.Equal(42, input.ReadUInt16());
        input.BeginPacket();
        Assert.Equal(9, input.ReadUInt16());
        input.Finish();
    }

    [Fact]
    public void RejectsBadPacketSizesAndInvalidLengthPrefixes()
    {
        foreach (int n in new[] { -1, 0, 1, 1_048_577, int.MaxValue })
        {
            using var bad = new MemoryStream(BitConverter.GetBytes(n));
            Assert.Throws<InvalidDataException>(new WireInput(bad).BeginPacket);
        }
        using var shortPacket = new MemoryStream([5, 0, 0, 0, 1]);
        Assert.Throws<EndOfStreamException>(new WireInput(shortPacket).BeginPacket);
        using var invalid = new MemoryStream([3, 0, 0, 0, 128, 128, 128]);
        var input = new WireInput(invalid);
        input.BeginPacket();
        Assert.Throws<InvalidDataException>(() => input.ReadString());
    }

    [Fact]
    public void DirectMemoryCounterIsResidentBytesOfTheTargetProcess()
    {
        using var process = Process.GetCurrentProcess();
        long resident = ChildProcessGuard.ReadWorkingSetBytes(process);
        process.Refresh();
        Assert.True(resident > 0);
        Assert.InRange(resident, process.WorkingSet64 / 2, process.WorkingSet64 * 2);
    }
}
