using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Mcu;

public sealed record RenodeBoard(string BoardId, BoardProfile Profile, string FactoryElf, int? MipsOverride = null)
{
    internal EcuManifest? Ecu { get; init; }
    public int Mips => MipsOverride ?? Profile.DefaultMips;
    public IReadOnlyList<byte> CdcEndpoints { get; init; } = [];
}
public readonly record struct BoardImu(string BoardId, Vector3 Acceleration, Vector3 AngularVelocity);
public readonly record struct BoardStatus(string BoardId, ulong Instructions, ulong Pc, bool Offline, uint CanOverflows, bool UserFirmware, long UptimeUs = 0);
public sealed record RenodeTick(long TimeUs, IReadOnlyList<BusFrame> Can, IReadOnlyList<SerialPacket> Serial,
    IReadOnlyList<BoardStatus> Boards);
