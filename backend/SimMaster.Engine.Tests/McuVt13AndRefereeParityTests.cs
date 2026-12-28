using System.Buffers.Binary;
using System.Net.WebSockets;
using System.Numerics;
using System.Text;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using SimMaster.Engine.Services;
using SimMaster.Mcu;
using SimMaster.Physics;
using SimMaster.Referee;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class McuVt13AndRefereeParityTests : IDisposable
{
    private readonly string _tempRoot;

    public McuVt13AndRefereeParityTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"mcu-referee-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempRoot))
                Directory.Delete(_tempRoot, recursive: true);
        }
        catch
        {
            // Ignore transient file locks on Windows during test cleanup.
        }
    }

    [Fact]
    public async Task SimRefereeSync_DeserializesFractionalChassisPower_AndHandlesTriggerHitAndClearCustomUi()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            RenodeDir = Path.Combine(_tempRoot, "no-renode"),
            QemuDir = Path.Combine(_tempRoot, "no-qemu"),
            ConfigDir = Path.Combine(_tempRoot, "config"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        using var ws = new ClientWebSocket();
        await ws.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);

        await SendEnvelopeAsync(ws, "hello-ref", "engine.hello",
            new EngineHelloPayload(1, "0.13.0", "ref-cli", "browser", "Referee Parity Test"));
        _ = await ReceiveTypeAsync(ws, "engine.welcome", e => e.Id == "hello-ref");

        // Send a realistic sim.refereeSync payload containing fractional chassisPowerWatts and chassisPowerLimitWatts
        // (regression guard for JsonException on $.robots[1].chassisPowerWatts).
        var rawRefereeSync = new
        {
            sequence = 12,
            resetSequence = 1,
            arenaId = "rmuc2027_7v7",
            stage = 4,
            phaseRemainingSeconds = 398.4,
            elapsedSeconds = 21.6,
            redGold = 350,
            blueGold = 210,
            redBaseHp = 5000,
            blueBaseHp = 4800,
            redOutpostHp = 1500,
            blueOutpostHp = 1200,
            redScore = 0,
            blueScore = 0,
            redControl = 42,
            blueControl = 18,
            winnerTeam = 0,
            winReasonCode = 0,
            currentRound = 1,
            totalRounds = 1,
            muzzleSpeedMps = 25.0,
            redDamageDealt = 450,
            blueDamageDealt = 210,
            redAmmoPurchased = 120,
            blueAmmoPurchased = 80,
            robots = new object[]
            {
                new
                {
                    robotId = 3,
                    team = "red",
                    profileId = "wheel_leg",
                    hp = 185,
                    maxHp = 200,
                    level = 2,
                    experience = 120.5,
                    ammoRemaining = 140,
                    ammoReserve = 60,
                    currentHeat = 42.5,
                    heatLimit = 100,
                    coolingRate = 40.0,
                    baseCoolingRate = 20.0,
                    chassisPowerWatts = 62.47,
                    chassisPowerLimitWatts = 80.5,
                    superCapEnergyRatio = 0.82,
                    chassisCutSeconds = 0.0,
                    overpowerRemainingSeconds = 0.0,
                    respawnRemainingSeconds = 0.0,
                    respawnTotalSeconds = 0.0,
                    invulnerableSeconds = 0.0,
                    weaknessRemainingSeconds = 0.0,
                    fireLockRemainingSeconds = 0.0,
                    isAlive = true,
                    isOnline = true,
                    isDisabled = false,
                    isHeatLocked = false,
                    isRedCardEjected = false,
                    yellowCards = 0,
                    inSupplyZone = false,
                    damageDealt = 450,
                    kills = 1,
                    rfidMask1 = 5u,
                    rfidMask2 = 1u,
                    hasParticipated = true,
                    outOfCombatSeconds = 0.0,
                    buffs = new object[]
                    {
                        new { kind = 1, value = 0.15, remainingSeconds = 5.0, totalSeconds = 10.0, sourceCode = 1, isSustainedActive = true },
                        new { kind = 2, value = 2.0, remainingSeconds = 4.0, totalSeconds = 8.0, sourceCode = 2, isSustainedActive = false }
                    }
                },
                new
                {
                    robotId = 103,
                    team = "blue",
                    profileId = "wheel_leg",
                    hp = 200,
                    maxHp = 200,
                    level = 1,
                    experience = 0.0,
                    ammoRemaining = 100,
                    ammoReserve = 0,
                    currentHeat = 0.0,
                    heatLimit = 100,
                    coolingRate = 20.0,
                    chassisPowerWatts = 14.3333,
                    chassisPowerLimitWatts = 60.0,
                    superCapEnergyRatio = 1.0,
                    chassisCutSeconds = 0.0,
                    overpowerRemainingSeconds = 0.0,
                    respawnRemainingSeconds = 0.0,
                    respawnTotalSeconds = 0.0,
                    invulnerableSeconds = 0.0,
                    weaknessRemainingSeconds = 0.0,
                    fireLockRemainingSeconds = 0.0,
                    isAlive = true,
                    isOnline = true,
                    isDisabled = false,
                    isHeatLocked = false,
                    isRedCardEjected = false,
                    yellowCards = 0,
                    inSupplyZone = false,
                    damageDealt = 210,
                    kills = 0,
                    rfidMask1 = 0u,
                    rfidMask2 = 0u,
                    buffs = Array.Empty<object>()
                }
            },
            territories = Array.Empty<object>(),
            rune = new
            {
                angleRad = 0.5,
                direction = 1,
                redStage = 0,
                blueStage = 0,
                redLitMask = 0,
                blueLitMask = 0,
                redRemainingSec = 0.0,
                blueRemainingSec = 0.0,
                isLarge = false,
                isStopped = false,
                redOpportunities = 1,
                blueOpportunities = 0,
                redLarge = false,
                blueLarge = false
            },
            customUiGraphics = Array.Empty<object>()
        };

        await SendEnvelopeAsync(ws, "sync-1", "sim.refereeSync", rawRefereeSync);
        await SendEnvelopeAsync(ws, "hit-1", "mcu.triggerHit", new McuTriggerHitPayload(ArmorId: 2, HitPosXMm: 14, HitPosYMm: -8, Reason: 0));
        await SendEnvelopeAsync(ws, "clear-1", "mcu.clearCustomUi", new McuClearCustomUiPayload());
        await SendEnvelopeAsync(ws, "ping-1", "engine.ping", new { });

        // Read until engine.pong arrives; fail immediately if any engine.error was emitted!
        var pongSeen = false;
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (!pongSeen && DateTime.UtcNow < deadline)
        {
            var env = await ReceiveEnvelopeAsync(ws, deadline - DateTime.UtcNow);
            Assert.NotEqual("engine.error", env.Type);
            if (env.Type == "engine.pong" && env.Id == "ping-1")
                pongSeen = true;
        }
        Assert.True(pongSeen, "Expected engine.pong with zero engine.error after sim.refereeSync / mcu.triggerHit / mcu.clearCustomUi.");

        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public void RefereeLink_AllDownlinkPackets_MatchNativeSpec_FromMappedMatchSnapshot()
    {
        var dto = new MatchSnapshotDto(
            Sequence: 10,
            ResetSequence: 2,
            ArenaId: "rmuc2027_7v7",
            Stage: 4, // InProgress
            PhaseRemainingSeconds: 300.2,
            ElapsedSeconds: 119.8,
            RedGold: 420,
            BlueGold: 180,
            RedBaseHp: 4900,
            BlueBaseHp: 4300,
            RedOutpostHp: 1400,
            BlueOutpostHp: 900,
            RedScore: 0,
            BlueScore: 0,
            RedControl: 55,
            BlueControl: 21,
            WinnerTeam: 0,
            WinReasonCode: 0,
            CurrentRound: 1,
            TotalRounds: 1,
            Robots:
            [
                new MatchRobotSnapshotDto(
                    RobotId: 7, Team: "red", ProfileId: "wheel_leg",
                    Hp: 400, MaxHp: 400, Level: 1, Experience: 0,
                    AmmoRemaining: 175, AmmoReserve: 50,
                    CurrentHeat: 37.0, HeatLimit: 100, CoolingRate: 60.0,
                    ChassisPowerWatts: 48.25, ChassisPowerLimitWatts: 100.0,
                    SuperCapEnergyRatio: 0.5, // BufferJ = 30
                    ChassisCutSeconds: 0, OverpowerRemainingSeconds: 0,
                    RespawnRemainingSeconds: 0, RespawnTotalSeconds: 0,
                    InvulnerableSeconds: 0, WeaknessRemainingSeconds: 0, FireLockRemainingSeconds: 0,
                    IsAlive: true, IsOnline: true, IsDisabled: false, IsHeatLocked: false, IsRedCardEjected: false,
                    YellowCards: 1, InSupplyZone: false, DamageDealt: 320, Kills: 0,
                    RfidMask1: 0x8000_0005u, // bit 31 must be masked out -> 0x0000_0005
                    RfidMask2: 0x0000_0301u, // bits above 8 must be masked out -> 0x0101
                    Buffs:
                    [
                        new MatchBuffDto(Kind: (int)RefereeBuffKind.Defense, Value: 0.25, RemainingSeconds: 5, TotalSeconds: 5),           // Defense +25% -> byte 25
                        new MatchBuffDto(Kind: (int)RefereeBuffKind.Healing, Value: 40.0, RemainingSeconds: 5, TotalSeconds: 5),           // Heal 40 HP/s on 400 MaxHp -> byte 10
                        new MatchBuffDto(Kind: (int)RefereeBuffKind.CoolingMultiplier, Value: 3.0, RemainingSeconds: 5, TotalSeconds: 5),  // Cooling 3x on base 20 -> delta 40
                        new MatchBuffDto(Kind: (int)RefereeBuffKind.Attack, Value: 1.5, RemainingSeconds: 5, TotalSeconds: 5),             // Attack 1.5x -> uint16 50
                        new MatchBuffDto(Kind: (int)RefereeBuffKind.Vulnerability, Value: 0.30, RemainingSeconds: 5, TotalSeconds: 5)      // Vulnerability +30% -> byte 30
                    ],
                    BaseCoolingRate: 20.0,
                    HasParticipated: true,
                    OutOfCombatSeconds: 0.0),
                new MatchRobotSnapshotDto(
                    RobotId: 3, Team: "red", ProfileId: "wheel_leg",
                    Hp: 180, MaxHp: 200, Level: 2, Experience: 100,
                    AmmoRemaining: 80, AmmoReserve: 20,
                    CurrentHeat: 10, HeatLimit: 100, CoolingRate: 20,
                    ChassisPowerWatts: 55.5, ChassisPowerLimitWatts: 60.0,
                    SuperCapEnergyRatio: 1.0,
                    ChassisCutSeconds: 0, OverpowerRemainingSeconds: 0,
                    RespawnRemainingSeconds: 0, RespawnTotalSeconds: 0,
                    InvulnerableSeconds: 0, WeaknessRemainingSeconds: 0, FireLockRemainingSeconds: 0,
                    IsAlive: true, IsOnline: true, IsDisabled: false, IsHeatLocked: false, IsRedCardEjected: false,
                    YellowCards: 0, InSupplyZone: false, DamageDealt: 200, Kills: 1,
                    RfidMask1: 0, RfidMask2: 0, Buffs: [],
                    BaseCoolingRate: 20.0, HasParticipated: true, OutOfCombatSeconds: 0),
                new MatchRobotSnapshotDto(
                    RobotId: 4, Team: "red", ProfileId: "wheel_leg",
                    Hp: 200, MaxHp: 200, Level: 1, Experience: 0,
                    AmmoRemaining: 0, AmmoReserve: 0,
                    CurrentHeat: 0, HeatLimit: 100, CoolingRate: 20,
                    ChassisPowerWatts: 0, ChassisPowerLimitWatts: 60,
                    SuperCapEnergyRatio: 1.0,
                    ChassisCutSeconds: 0, OverpowerRemainingSeconds: 0,
                    RespawnRemainingSeconds: 0, RespawnTotalSeconds: 0,
                    InvulnerableSeconds: 0, WeaknessRemainingSeconds: 0, FireLockRemainingSeconds: 0,
                    IsAlive: true, IsOnline: false, IsDisabled: false, IsHeatLocked: false, IsRedCardEjected: false,
                    YellowCards: 0, InSupplyZone: false, DamageDealt: 0, Kills: 0,
                    RfidMask1: 0, RfidMask2: 0, Buffs: [],
                    BaseCoolingRate: 20.0, HasParticipated: false, OutOfCombatSeconds: 0)
            ],
            Territories:
            [
                new MatchTerritorySnapshotDto("red", (int)RefereeTerritoryKind.Outpost, "red", "red", 5, 10, "red", RedActive: true, BlueActive: false),
                new MatchTerritorySnapshotDto("red", (int)RefereeTerritoryKind.Base, "red", "", 5, 10, "none", RedActive: true, BlueActive: false)
            ],
            Rune: new MatchRuneSnapshotDto(
                AngleRad: 0, Direction: 1, RedStage: 0, BlueStage: 0, RedLitMask: 0, BlueLitMask: 0,
                RedRemainingSec: 0, BlueRemainingSec: 0, IsLarge: false, IsStopped: false,
                RedOpportunities: 1, BlueOpportunities: 0, RedLarge: false, BlueLarge: false),
            CustomUiGraphics: [],
            MuzzleSpeedMps: 25.0,
            RedDamageDealt: 520,
            BlueDamageDealt: 120,
            RedAmmoPurchased: 150,
            BlueAmmoPurchased: 50,
            RedDartWindowSeconds: 18.0,
            BlueDartWindowSeconds: null,
            RedDartInfo: 0x0200,
            BlueDartInfo: 0);

        // Pose uses distinct ChassisYawRad (0) vs GimbalWorldYawRad (pi/2 = 90 deg) so we prove 0x0203 uses GimbalWorldYawRad!
        var pose = new HilRobotPoseSnapshot(
            Slot: RobotSlotId.Red7Sentry,
            RobotId: 7,
            ProfileId: "wheel_leg",
            ArenaId: "rmuc2027_7v7",
            SimTimeSec: 12.0,
            PositionMj: new Vector3(2.0f, -1.5f, 0.25f), // glTF XZ = (2.0, +1.5) -> ref (14 - 2 = 12, 7.5 + 1.5 = 9.0)
            OrientationMj: Quaternion.Identity,
            LinearVelocityMj: Vector3.Zero,
            AngularVelocityMj: Vector3.Zero,
            ChassisYawRad: 0f,
            ChassisPitchRad: 0f,
            ChassisRollRad: 0f,
            GimbalWorldYawRad: MathF.PI / 2f, // (270 - 90) mod 360 = 180 deg!
            GimbalPitchRad: 0f,
            Joints: new Dictionary<string, double>(),
            JointVelocities: new Dictionary<string, double>(),
            IsGrounded: true,
            CircuitBreakerTrips: 0,
            LastStepMs: 0.5,
            ActiveContactCount: 0);

        var remoteObstacles = new[]
        {
            new RemoteRobotObstacle(3, new Vector3(-3.0f, 2.0f, 0.2f), Quaternion.Identity, 0.28f, 0.25f)
            // glTF XZ = (-3.0, -2.0) -> ref (14 - (-3) = 17.0, 7.5 - 2.0 = 5.5)
        };

        var ctx = new SessionContextSnapshot(ArenaMapId.Arena7v7, "wheel_leg", 7, dto);
        var inputs = McuHilBridgeSupport.BuildMcuInputs(
            ctx, world: null, voltage: 24.0, friction: 1.0,
            remoteObstacles: remoteObstacles, preCapturedPose: pose);

        Assert.True(inputs.Power.TripEnabled);
        Assert.False(inputs.WorldFrozen);
        Assert.Equal(MathF.PI / 2f, inputs.Referee.YawRad, 4);

        Assert.Equal(60.0, inputs.Referee.BufferJ, 3); // RefereeState.From defaults to 60J; RobotHardware.Tick supplies live physical BufferJ

        // Drive real RefereeLink (passing a live physical BufferJ = 30 just like RobotHardware.Tick) and parse every UART packet!
        var link = new RefereeLink("uart", "up", "usart6");
        var serial = new List<SerialPacket>();
        var can = new List<BusFrame>();
        link.Update(inputs.Referee with { BufferJ = 30 }, nowUs: 0, serial, can);
        link.TriggerHit(armorId: 2, reason: 0, nowUs: 10_000, xMm: 12, yMm: -7);
        link.TriggerShot(speedMps: 24.5f, hz: 12, nowUs: 20_000);
        // Trigger finish for 0x0002 winner = Red (1)
        var endedInputs = McuHilBridgeSupport.BuildMcuInputs(
            ctx with { MatchSnapshot = dto with { Stage = 5, WinnerTeam = 1, WinReasonCode = 1 } },
            world: null, voltage: 24.0, friction: 1.0, preCapturedPose: pose);
        link.Update(endedInputs.Referee, nowUs: 100_000, serial, can);
        // Flush queued serial bytes through transport (~115200 baud)
        for (long t = 120_000; t <= 1_000_000; t += 20_000)
            link.Update(endedInputs.Referee, nowUs: t, serial, can);

        var packets = ParseUartFrames(serial);

        // 0x0001 game_status
        var p0001 = packets[0x0001][0];
        Assert.Equal(1 | (4 << 4), p0001[0]); // RMUC=1, InProgress=4
        Assert.Equal((ushort)301, BinaryPrimitives.ReadUInt16LittleEndian(p0001.AsSpan(1)));
        Assert.True(BinaryPrimitives.ReadUInt64LittleEndian(p0001.AsSpan(3)) > 0);

        // 0x0002 game_result
        Assert.Equal((byte)1, packets[0x0002][0][0]); // Red wins

        // 0x0003 game_robot_HP
        var p0003 = packets[0x0003][0];
        Assert.Equal((ushort)180, BinaryPrimitives.ReadUInt16LittleEndian(p0003.AsSpan(4)));  // Red 3 HP
        Assert.Equal((ushort)0, BinaryPrimitives.ReadUInt16LittleEndian(p0003.AsSpan(6)));    // Red 4 never joined -> 0
        Assert.Equal((short)400, BinaryPrimitives.ReadInt16LittleEndian(p0003.AsSpan(8)));    // Damage diff 520 - 120
        Assert.Equal((ushort)400, BinaryPrimitives.ReadUInt16LittleEndian(p0003.AsSpan(10))); // Red 7 Sentry HP
        Assert.Equal((ushort)1400, BinaryPrimitives.ReadUInt16LittleEndian(p0003.AsSpan(12)));
        Assert.Equal((ushort)4900, BinaryPrimitives.ReadUInt16LittleEndian(p0003.AsSpan(14)));
        Assert.Equal((ushort)900, BinaryPrimitives.ReadUInt16LittleEndian(p0003.AsSpan(16)));
        Assert.Equal((ushort)4300, BinaryPrimitives.ReadUInt16LittleEndian(p0003.AsSpan(18)));
        Assert.Equal((ushort)55, BinaryPrimitives.ReadUInt16LittleEndian(p0003.AsSpan(20)));
        Assert.Equal((ushort)21, BinaryPrimitives.ReadUInt16LittleEndian(p0003.AsSpan(22)));

        // 0x0101 event_data (Red Outpost TempOwner=Red -> owner=1 at bits 28..29; HighGround=Red -> hill=1 at bits 18..19)
        var p0101 = packets[0x0101][0];
        uint event1 = BinaryPrimitives.ReadUInt32LittleEndian(p0101);
        Assert.Equal(1u, (event1 >> 28) & 3u);
        Assert.Equal(1u, (event1 >> 18) & 3u);

        // 0x0104 referee_warning (Red 7 yellow card)
        var p0104 = packets[0x0104][0];
        Assert.Equal((byte)2, p0104[0]); // Yellow card
        Assert.Equal((byte)7, p0104[1]);
        Assert.Equal((byte)1, p0104[2]);

        // 0x0105 dart_info
        var p0105 = packets[0x0105][0];
        Assert.Equal((byte)18, p0105[0]);
        Assert.Equal((ushort)0x0200, BinaryPrimitives.ReadUInt16LittleEndian(p0105.AsSpan(1)));

        // 0x0201 robot_status (base cooling rate = 20, NOT buffed 60!)
        var p0201 = packets[0x0201][0];
        Assert.Equal((byte)7, p0201[0]);
        Assert.Equal((ushort)400, BinaryPrimitives.ReadUInt16LittleEndian(p0201.AsSpan(2)));
        Assert.Equal((ushort)20, BinaryPrimitives.ReadUInt16LittleEndian(p0201.AsSpan(6)));
        Assert.Equal((ushort)100, BinaryPrimitives.ReadUInt16LittleEndian(p0201.AsSpan(8)));
        Assert.Equal((ushort)100, BinaryPrimitives.ReadUInt16LittleEndian(p0201.AsSpan(10)));
        Assert.Equal(25f, BinaryPrimitives.ReadSingleLittleEndian(p0201.AsSpan(12)), 3);
        Assert.Equal((byte)7, p0201[16]); // Gimbal + Chassis + Shooter ON

        // 0x0202 power_heat_data (BufferJ=30, 17mm heat=37)
        var p0202 = packets[0x0202][0];
        Assert.Equal((ushort)30, BinaryPrimitives.ReadUInt16LittleEndian(p0202.AsSpan(8)));
        Assert.Equal((ushort)37, BinaryPrimitives.ReadUInt16LittleEndian(p0202.AsSpan(10)));

        // 0x0203 robot_pos (refX=12.0, refY=9.0, angle=(270-90)=180 deg from GimbalWorldYawRad!)
        var p0203 = packets[0x0203][0];
        Assert.Equal(12.0f, BinaryPrimitives.ReadSingleLittleEndian(p0203.AsSpan(0)), 3);
        Assert.Equal(9.0f, BinaryPrimitives.ReadSingleLittleEndian(p0203.AsSpan(4)), 3);
        Assert.Equal(180.0f, BinaryPrimitives.ReadSingleLittleEndian(p0203.AsSpan(8)), 3);

        // 0x0204 buff (heal=10%, cooling delta=20*3-20=40/s, defense=25%, vulnerability=30%, attack=50%)
        var p0204 = packets[0x0204][0];
        Assert.Equal((byte)10, p0204[0]);
        Assert.Equal((ushort)40, BinaryPrimitives.ReadUInt16LittleEndian(p0204.AsSpan(1)));
        Assert.Equal((byte)25, p0204[3]);
        Assert.Equal((byte)30, p0204[4]);
        Assert.Equal((ushort)50, BinaryPrimitives.ReadUInt16LittleEndian(p0204.AsSpan(5)));

        // 0x0206 hurt_data
        var p0206 = packets[0x0206][0];
        Assert.Equal((byte)2, p0206[0]); // armorId=2, reason=0
        Assert.Equal((ushort)1, BinaryPrimitives.ReadUInt16LittleEndian(p0206.AsSpan(1)));
        Assert.Equal((short)12, BinaryPrimitives.ReadInt16LittleEndian(p0206.AsSpan(3)));
        Assert.Equal((short)-7, BinaryPrimitives.ReadInt16LittleEndian(p0206.AsSpan(5)));

        // 0x0207 shoot_data
        var p0207 = packets[0x0207][0];
        Assert.Equal((byte)1, p0207[0]); // 17mm
        Assert.Equal((byte)1, p0207[1]); // 17mm barrel
        Assert.Equal((byte)12, p0207[2]);
        Assert.Equal(24.5f, BinaryPrimitives.ReadSingleLittleEndian(p0207.AsSpan(3)), 3);

        // 0x0208 projectile_allowance
        var p0208 = packets[0x0208][0];
        Assert.Equal((ushort)175, BinaryPrimitives.ReadUInt16LittleEndian(p0208.AsSpan(0)));
        Assert.Equal((ushort)420, BinaryPrimitives.ReadUInt16LittleEndian(p0208.AsSpan(4)));
        Assert.Equal((ushort)50, BinaryPrimitives.ReadUInt16LittleEndian(p0208.AsSpan(6)));

        // 0x0209 rfid_status (31-bit + 9-bit masked)
        var p0209 = packets[0x0209][0];
        Assert.Equal(0x0000_0005u, BinaryPrimitives.ReadUInt32LittleEndian(p0209.AsSpan(0)));
        Assert.Equal((ushort)0x0101, BinaryPrimitives.ReadUInt16LittleEndian(p0209.AsSpan(4)));

        // 0x020B ground_robot_position (Sentry ally Red 3 at offset 16: refX=17.0, refY=5.5)
        var p020B = packets[0x020B][0];
        Assert.Equal(17.0f, BinaryPrimitives.ReadSingleLittleEndian(p020B.AsSpan(16)), 3);
        Assert.Equal(5.5f, BinaryPrimitives.ReadSingleLittleEndian(p020B.AsSpan(20)), 3);

        // 0x020D sentry_info (quota = 1000 - 150 = 850 << 1, outOfCombat bit 0 = 1, rune_available bit 14 = 1)
        var p020D = packets[0x020D][0];
        ushort sentryMode = BinaryPrimitives.ReadUInt16LittleEndian(p020D.AsSpan(4));
        Assert.Equal(1, sentryMode & 1);
        Assert.Equal(850, (sentryMode >> 1) & 0x7FF);
        Assert.Equal(1, (sentryMode >> 14) & 1);
    }

    [Fact]
    public void RefereeLink_PowerPorts_ChassisCutAndHeatLock_PreserveGimbal_AndLabFlatDisablesTrip()
    {
        var baseDto = McuHilBridgeSupport.CreateDefaultMatchSnapshot(
            ArenaMapId.Arena7v7, "wheel_leg", 3, sequence: 1, resetSequence: 1) with { Stage = 4 };
        var r = baseDto.Robots[0] with { AmmoRemaining = 50 };

        // Chassis cut: IsDisabled=true + ChassisCutSeconds>0 -> Gimbal=true, Chassis=false, Shooter=true!
        var cutState = McuHilBridgeSupport.MapMatchSnapshotToRefereeState(
            baseDto with { Robots = [r with { IsDisabled = true, ChassisCutSeconds = 3.0 }] },
            ArenaMapId.Arena7v7, RobotSlotId.Red3Infantry, Vector3.Zero, 0f);
        Assert.True(cutState.Ports.Gimbal);
        Assert.False(cutState.Ports.Chassis);
        Assert.True(cutState.Ports.Shooter);

        // Zero ammo in Running stage cuts Shooter ONLY while keeping Gimbal and Chassis powered
        var noAmmoState = McuHilBridgeSupport.MapMatchSnapshotToRefereeState(
            baseDto with { Robots = [r with { AmmoRemaining = 0, AmmoReserve = 0 }] },
            ArenaMapId.Arena7v7, RobotSlotId.Red3Infantry, Vector3.Zero, 0f);
        Assert.True(noAmmoState.Ports.Gimbal);
        Assert.True(noAmmoState.Ports.Chassis);
        Assert.False(noAmmoState.Ports.Shooter);

        // Heat lock: IsDisabled=true + IsHeatLocked=true -> Gimbal=true, Chassis=true, Shooter=false!
        var heatState = McuHilBridgeSupport.MapMatchSnapshotToRefereeState(
            baseDto with { Robots = [r with { IsDisabled = true, IsHeatLocked = true }] },
            ArenaMapId.Arena7v7, RobotSlotId.Red3Infantry, Vector3.Zero, 0f);
        Assert.True(heatState.Ports.Gimbal);
        Assert.True(heatState.Ports.Chassis);
        Assert.False(heatState.Ports.Shooter);

        // Offline: IsOnline=false -> ALL 3 ports false!
        var offlineState = McuHilBridgeSupport.MapMatchSnapshotToRefereeState(
            baseDto with { Robots = [r with { IsOnline = false }] },
            ArenaMapId.Arena7v7, RobotSlotId.Red3Infantry, Vector3.Zero, 0f);
        Assert.False(offlineState.Ports.Gimbal);
        Assert.False(offlineState.Ports.Chassis);
        Assert.False(offlineState.Ports.Shooter);

        // LabFlat FreeRoam disables chassis circuit-breaker tripping; Paused freezes MCU world & preserves PausedFromPhase.
        var labCtx = new SessionContextSnapshot(
            ArenaMapId.LabFlat, "wheel_leg", 3,
            baseDto with { ArenaId = "lab_flat", Stage = 4 });
        var labInputs = McuHilBridgeSupport.BuildMcuInputs(labCtx, null, 24.0, 1.0);
        Assert.False(labInputs.Power.TripEnabled);
        Assert.False(labInputs.WorldFrozen);

        var pausedCtx = new SessionContextSnapshot(
            ArenaMapId.Arena7v7, "wheel_leg", 3,
            baseDto with { Stage = 6, PausedFromStage = 4 });
        var pausedInputs = McuHilBridgeSupport.BuildMcuInputs(pausedCtx, null, 24.0, 1.0);
        Assert.True(pausedInputs.WorldFrozen);
        Assert.Equal(MatchPhase.Running, pausedInputs.Referee.Match.PausedFromPhase);

        // Settlement (Stage 5) & Red-Card ejection cut ALL 3 rails
        var settledState = McuHilBridgeSupport.MapMatchSnapshotToRefereeState(
            baseDto with { Stage = 5, Robots = [r] },
            ArenaMapId.Arena7v7, RobotSlotId.Red3Infantry, Vector3.Zero, 0f);
        Assert.False(settledState.Ports.Gimbal);
        Assert.False(settledState.Ports.Chassis);
        Assert.False(settledState.Ports.Shooter);

        var redCardState = McuHilBridgeSupport.MapMatchSnapshotToRefereeState(
            baseDto with { Robots = [r with { Hp = 0, IsAlive = false, IsRedCardEjected = true }] },
            ArenaMapId.Arena7v7, RobotSlotId.Red3Infantry, Vector3.Zero, 0f);
        Assert.False(redCardState.Ports.Gimbal);
        Assert.False(redCardState.Ports.Chassis);
        Assert.False(redCardState.Ports.Shooter);

        // FreeRoam (lab_flat) with 0 ammo keeps all 3 rails ON
        var freeZeroAmmo = McuHilBridgeSupport.MapMatchSnapshotToRefereeState(
            baseDto with { ArenaId = "lab_flat", Stage = 0, Robots = [r with { AmmoRemaining = 0, AmmoReserve = 0 }] },
            ArenaMapId.LabFlat, RobotSlotId.Red3Infantry, Vector3.Zero, 0f);
        Assert.True(freeZeroAmmo.Ports.Gimbal);
        Assert.True(freeZeroAmmo.Ports.Chassis);
        Assert.True(freeZeroAmmo.Ports.Shooter);

        // Explicit DTO rail booleans propagate cleanly when cutting individual rails
        var explicitCut = McuHilBridgeSupport.MapMatchSnapshotToRefereeState(
            baseDto with { Robots = [r with { ShooterPowerOn = false }] },
            ArenaMapId.Arena7v7, RobotSlotId.Red3Infantry, Vector3.Zero, 0f);
        Assert.True(explicitCut.Ports.Gimbal);
        Assert.True(explicitCut.Ports.Chassis);
        Assert.False(explicitCut.Ports.Shooter);
    }

    [Fact]
    public void CanMotors_And_0x0201_EnforceIndependent3RailPowerCutoffs_ZeroTorqueAndCanSilence()
    {
        var spec = new MotorSpec("DJI_CURRENT", MaxTorqueNm: 3.0, MaxCurrentA: 20.0,
            Inertia: 0.001, ResistanceOhm: 0.2, Viscosity: 0.01, RawCurrent: 16384);
        var chassisMotor = new CanMotor(
            new MotorBinding("wheel_l", "wheel_l", "down", "can1", "M3508", 0x200, 0x201, "chassis"), spec);
        var gimbalMotor = new CanMotor(
            new MotorBinding("yaw", "gimbal_yaw", "up", "can1", "GM6020", 0x1FF, 0x205, "gimbal"), spec);
        var shooterMotor = new CanMotor(
            new MotorBinding("fric_l", "fric_l", "up", "can2", "M3508", 0x200, 0x201, "shooter"), spec);
        var motors = new[] { chassisMotor, gimbalMotor, shooterMotor };

        var fullCmd = new byte[8];
        BinaryPrimitives.WriteInt16BigEndian(fullCmd.AsSpan(0), 8192); // 50% torque on slot 0 (0x201 & 0x205)

        void StepRailTick(PowerPorts ports, long nowUs, out List<BusFrame> emittedFrames)
        {
            emittedFrames = [];
            foreach (var m in motors)
            {
                bool powered = ports.Supplies(m.Binding.PowerPort);
                m.Step(angleRad: 0, speedRadS: 0, voltage: 24.0, powered: powered, dt: 0.001);
                m.Receive(new CanFrame(m.Binding.CommandId, fullCmd));
                m.Step(angleRad: 0, speedRadS: 0, voltage: 24.0, powered: powered, dt: 0.001);
                m.Advance(nowUs + 2000, emittedFrames);
            }
        }

        // 1. All 3 rails ON -> all 3 motors powered, online, non-zero torque, emitting CAN feedback
        StepRailTick(new PowerPorts(Chassis: true, Gimbal: true, Shooter: true), nowUs: 0, out var allOnFrames);
        Assert.All(motors, m =>
        {
            Assert.True(m.Powered);
            Assert.True(m.Online);
            Assert.True(Math.Abs(m.Actual.TorqueNm) > 0.5);
        });
        Assert.Contains(allOnFrames, f => f.BoardId == "down" && f.Bus == "can1" && f.Frame.Id == 0x201);
        Assert.Contains(allOnFrames, f => f.BoardId == "up" && f.Bus == "can1" && f.Frame.Id == 0x205);
        Assert.Contains(allOnFrames, f => f.BoardId == "up" && f.Bus == "can2" && f.Frame.Id == 0x201);

        // 2. Zero-ammo shooter cutoff (Chassis=ON, Gimbal=ON, Shooter=OFF)
        StepRailTick(new PowerPorts(Chassis: true, Gimbal: true, Shooter: false), nowUs: 10_000, out var noShooterFrames);
        Assert.True(chassisMotor.Powered && chassisMotor.Online && Math.Abs(chassisMotor.Actual.TorqueNm) > 0.5);
        Assert.True(gimbalMotor.Powered && gimbalMotor.Online && Math.Abs(gimbalMotor.Actual.TorqueNm) > 0.5);
        Assert.False(shooterMotor.Powered);
        Assert.False(shooterMotor.Online);
        Assert.Equal(0.0, shooterMotor.Actual.TorqueNm, 6);
        Assert.DoesNotContain(noShooterFrames, f => f.BoardId == "up" && f.Bus == "can2");

        // 3. 5s chassis overpower cut (Chassis=OFF, Gimbal=ON, Shooter=ON)
        StepRailTick(new PowerPorts(Chassis: false, Gimbal: true, Shooter: true), nowUs: 20_000, out var noChassisFrames);
        Assert.False(chassisMotor.Powered);
        Assert.False(chassisMotor.Online);
        Assert.Equal(0.0, chassisMotor.Actual.TorqueNm, 6);
        Assert.DoesNotContain(noChassisFrames, f => f.BoardId == "down" && f.Bus == "can1");
        Assert.True(gimbalMotor.Powered && gimbalMotor.Online && Math.Abs(gimbalMotor.Actual.TorqueNm) > 0.5);
        Assert.True(shooterMotor.Powered && shooterMotor.Online && Math.Abs(shooterMotor.Actual.TorqueNm) > 0.5);

        // 4. Dead / Red-card / Settlement (all 3 OFF) -> zero torque & zero CAN feedback on all 3 buses!
        StepRailTick(new PowerPorts(Chassis: false, Gimbal: false, Shooter: false), nowUs: 30_000, out var allOffFrames);
        Assert.All(motors, m =>
        {
            Assert.False(m.Powered);
            Assert.False(m.Online);
            Assert.Equal(0.0, m.Actual.TorqueNm, 6);
        });
        Assert.Empty(allOffFrames);

        // 5. Verify 0x0201 wire byte 16 bit packing: bit0=gimbal, bit1=chassis, bit2=shooter
        byte Encode0201PowerByte(PowerPorts ports)
        {
            var link = new RefereeLink("uart", "up", "usart6");
            var serial = new List<SerialPacket>();
            var can = new List<BusFrame>();
            var st = new RefereeState { RobotId = 3, Ports = ports };
            link.Update(st, nowUs: 0, serial, can);
            for (long t = 10_000; t <= 200_000; t += 10_000)
                link.Update(st, nowUs: t, serial, can);
            return ParseUartFrames(serial)[0x0201][0][16];
        }

        Assert.Equal((byte)0b111, Encode0201PowerByte(new PowerPorts(true, true, true)));
        Assert.Equal((byte)0b011, Encode0201PowerByte(new PowerPorts(true, true, false)));
        Assert.Equal((byte)0b101, Encode0201PowerByte(new PowerPorts(false, true, true)));
        Assert.Equal((byte)0b000, Encode0201PowerByte(new PowerPorts(false, false, false)));
    }

    [Fact]
    public void McuHilBridgeSupport_ForwardsLivePowerDispersionFlags_IsMatchFireLocked_AndChassisEnergyReset()
    {
        var baseDto = McuHilBridgeSupport.CreateDefaultMatchSnapshot(
            ArenaMapId.Arena7v7, "wheel_leg", 3, sequence: 1, resetSequence: 1) with { Stage = 4 };
        var lockedRobot = baseDto.Robots[0] with
        {
            AmmoRemaining = 50,
            IsMatchFireLocked = true,
            YellowWindowSeconds = 18.0,
            ScreenBlockSeconds = 4.5,
            FireLockRemainingSeconds = 12.0
        };
        var ctx = new SessionContextSnapshot(
            ArenaMapId.Arena7v7, "wheel_leg", 3,
            baseDto with { Robots = [lockedRobot] });

        var inputs = McuHilBridgeSupport.BuildMcuInputs(
            ctx,
            world: null,
            voltage: 23.2,
            friction: 1.4,
            batteryResistanceMilliOhm: 65.0,
            chassisUnlimitedPower: true,
            superCapEnabled: false,
            muzzleSpeedRangeMps: 1.8,
            ballisticDispersionDistM: 12);

        // Live MCU electrical/power/dispersion parameters are wired directly (never hardcoded)
        Assert.False(inputs.Power.Enabled);
        Assert.False(inputs.Power.TripEnabled);
        Assert.False(inputs.Power.SuperCapEnabled);
        Assert.Equal(1.4, inputs.Power.WheelFriction, 4);
        Assert.Equal(23.2, inputs.Voltage, 4);
        Assert.Equal(65.0, inputs.ResistanceMilliOhm, 4);
        Assert.NotEqual(new BallisticDispersion(0f, 0), inputs.Dispersion);

        // Missing RefereeState flags mapped cleanly (IsMatchFireLocked cuts shooter port)
        Assert.NotNull(inputs.Referee.Unit);
        Assert.True(inputs.Referee.Unit!.IsMatchFireLocked);
        Assert.True(inputs.Referee.Unit.IsFireLocked);
        Assert.Equal(18.0, inputs.Referee.Unit.YellowWindowSeconds, 3);
        Assert.Equal(4.5, inputs.Referee.Unit.ScreenBlockSeconds, 3);
        Assert.Equal(12.0, inputs.Referee.Unit.FireLockRemainingSeconds, 3);
        Assert.False(inputs.Referee.Ports.Shooter);

        // ChassisEnergy.Reset() restores 60 J buffer and clears 5 s overpower cut
        var energy = new ChassisEnergy();
        var tripPolicy = new PowerControlProfile(
            Enabled: true, MaxPowerW: 60, SuperCapEnabled: false, WheelFriction: 1.0, TripEnabled: true, DrivePowered: true);
        for (int i = 0; i < 300; i++)
            energy.Settle(batteryW: 500, tripPolicy, energyJ: 0, capacityJ: 2000, thrust: 1, dt: 0.001);
        Assert.True(energy.State.BufferJ < 5.0);
        Assert.True(energy.State.CutSeconds > 0);

        energy.Reset();
        Assert.Equal(ChassisEnergy.BufferCapacity, energy.State.BufferJ, 4);
        Assert.Equal(0.0, energy.State.CutSeconds, 4);
    }

    [Fact]
    public async Task McuUpdateConfig_AppliesLiveInPlace_WithoutErrorOrRestart()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            RenodeDir = Path.Combine(_tempRoot, "no-renode"),
            QemuDir = Path.Combine(_tempRoot, "no-qemu"),
            ConfigDir = Path.Combine(_tempRoot, "config"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        using var ws = new ClientWebSocket();
        await ws.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);

        await SendEnvelopeAsync(ws, "hello-cfg", "engine.hello",
            new EngineHelloPayload(1, "0.13.0", "cfg-cli", "browser", "Config Live Test"));
        _ = await ReceiveTypeAsync(ws, "engine.welcome", e => e.Id == "hello-cfg");

        await SendEnvelopeAsync(ws, "cfg-1", "mcu.updateConfig", new McuUpdateConfigPayload(
            WheelFriction: 1.35,
            SupplyVoltage: 22.8,
            BatteryResistanceMilliOhm: 55.0,
            ChassisUnlimitedPower: true,
            SuperCapEnabled: false,
            MuzzleSpeedRangeMps: 1.2,
            BallisticDispersionDistM: 10));

        var reply = await ReceiveTypeAsync(ws, "mcu.hilStatus", e => e.Id == "cfg-1");
        var status = reply.Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.Null(status.Error);

        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public void RefereeLink_0x0301_CustomUiGraphics_AllEightPrimitives_LayerOrder_AndClear()
    {
        var link = new RefereeLink("uart", "up", "usart6");
        var state = new RefereeState { RobotId = 3 };
        var serial = new List<SerialPacket>();
        var can = new List<BusFrame>();
        link.Update(state, nowUs: 0, serial, can);

        // Pack 7 non-text primitives (0=Line, 1=Rect, 2=Circle, 3=Ellipse, 4=Arc, 5=Float, 6=Int) via 0x0104
        var seven = new byte[105];
        WriteFigure(seven.AsSpan(0, 15), name: 1, op: 1, type: 0, layer: 5, color: 0, a: 0, b: 0, width: 3, x: 100, y: 200, radius: 0, endX: 400, endY: 500);
        WriteFigure(seven.AsSpan(15, 15), name: 2, op: 1, type: 1, layer: 2, color: 1, a: 0, b: 0, width: 2, x: 50, y: 60, radius: 0, endX: 150, endY: 160);
        WriteFigure(seven.AsSpan(30, 15), name: 3, op: 1, type: 2, layer: 0, color: 2, a: 0, b: 0, width: 4, x: 960, y: 540, radius: 80, endX: 0, endY: 0);
        WriteFigure(seven.AsSpan(45, 15), name: 4, op: 1, type: 3, layer: 4, color: 3, a: 0, b: 0, width: 2, x: 960, y: 540, radius: 0, endX: 120, endY: 60);
        WriteFigure(seven.AsSpan(60, 15), name: 5, op: 1, type: 4, layer: 1, color: 6, a: 30, b: 210, width: 5, x: 960, y: 540, radius: 0, endX: 100, endY: 100);
        WriteNumberFigure(seven.AsSpan(75, 15), name: 6, op: 1, type: 5, layer: 8, color: 8, fontSize: 20, width: 2, x: 300, y: 700, rawInt32: 12345); // 12.345
        WriteNumberFigure(seven.AsSpan(90, 15), name: 7, op: 1, type: 6, layer: 7, color: 4, fontSize: 24, width: 2, x: 300, y: 650, rawInt32: -42);

        link.Receive(new SerialPacket("up", "usart6", Build0301Frame(0x0104, sender: 3, receiver: 0x0103, seven)), nowUs: 100_000);

        // Pack type 7 Char text via 0x0110 (45 bytes: 15-byte config + 30-byte text)
        var textPayload = new byte[45];
        var label = Encoding.UTF8.GetBytes("CAP 98%");
        WriteFigure(textPayload.AsSpan(0, 15), name: 8, op: 1, type: 7, layer: 9, color: 8, a: 28, b: label.Length, width: 3, x: 800, y: 900, radius: 0, endX: 0, endY: 0);
        label.CopyTo(textPayload.AsSpan(15));
        link.Receive(new SerialPacket("up", "usart6", Build0301Frame(0x0110, sender: 3, receiver: 0x0103, textPayload)), nowUs: 200_000);
        // Advance transport clock past 115200-baud UART serialization of both frames (~16 ms total)
        link.Update(state, nowUs: 400_000, serial, can);

        var graphics = link.Graphics;
        Assert.Equal(8, graphics.Count);
        // Sorted by layer ascending (0, 1, 2, 4, 5, 7, 8, 9)
        Assert.Equal([0, 1, 2, 4, 5, 7, 8, 9], graphics.Select(g => g.Layer).ToArray());
        Assert.Equal("12.345", graphics.Single(g => g.Type == 5).Text);
        Assert.Equal("-42", graphics.Single(g => g.Type == 6).Text);
        Assert.Equal("CAP 98%", graphics.Single(g => g.Type == 7).Text);
        Assert.Equal(30, graphics.Single(g => g.Type == 4).StartAngle);
        Assert.Equal(210, graphics.Single(g => g.Type == 4).EndAngle);

        // Duplicate accepted packets do not invalidate the sorted snapshot. Old
        // poses stay valid when the next accepted frame removes an entire layer.
        link.Receive(new SerialPacket("up", "usart6", Build0301Frame(0x0110, 3, 0x0103, textPayload)), nowUs: 500_000);
        link.Update(state, nowUs: 550_000, serial, can);
        Assert.Same(graphics, link.Graphics);
        link.Receive(new SerialPacket("up", "usart6", Build0301Frame(0x0100, 3, 0x0103, [1, 9])), nowUs: 600_000);
        link.Update(state, nowUs: 650_000, serial, can);
        Assert.Equal(7, link.Graphics.Count);
        Assert.DoesNotContain(link.Graphics, g => g.Layer == 9);
        Assert.Equal(8, graphics.Count);

        // ClearGraphics wipes all primitives cleanly
        link.ClearGraphics();
        Assert.Empty(link.Graphics);
    }

    [Fact]
    public void Vt13State_Encode_MatchesOfficial21ByteWireFormat()
    {
        var state = new Vt13State(
            Mode: 2, LeftX: -1f, LeftY: 1f, RightX: 0.5f, RightY: -0.5f, Wheel: 1f,
            Pause: true, Fn1: false, Fn2: true, Trigger: true,
            MouseX: 216, MouseY: 210, MouseZ: -100,
            MouseLeft: true, MouseRight: true, MouseMiddle: false, Keys: 0x0201);

        var wire = state.Encode();
        Assert.Equal(21, wire.Length);
        Assert.Equal(0xA9, wire[0]);
        Assert.Equal(0x53, wire[1]);

        ulong sticks = BinaryPrimitives.ReadUInt64LittleEndian(wire.AsSpan(2));
        Assert.Equal(1354UL, sticks & 0x7FF);           // RightX = 1024 + 330
        Assert.Equal(694UL, (sticks >> 11) & 0x7FF);    // RightY = 1024 - 330
        Assert.Equal(1684UL, (sticks >> 22) & 0x7FF);   // LeftY  = 1024 + 660
        Assert.Equal(364UL, (sticks >> 33) & 0x7FF);    // LeftX  = 1024 - 660
        Assert.Equal(2UL, (sticks >> 44) & 0x3);        // Mode S = 2
        Assert.Equal(1UL, (sticks >> 46) & 1);          // Pause
        Assert.Equal(0UL, (sticks >> 47) & 1);          // Fn1
        Assert.Equal(1UL, (sticks >> 48) & 1);          // Fn2
        Assert.Equal(1684UL, (sticks >> 49) & 0x7FF);   // Wheel = +1
        Assert.Equal(1UL, (sticks >> 60) & 1);          // Trigger

        Assert.Equal((short)216, BinaryPrimitives.ReadInt16LittleEndian(wire.AsSpan(10)));
        Assert.Equal((short)210, BinaryPrimitives.ReadInt16LittleEndian(wire.AsSpan(12)));
        Assert.Equal((short)-100, BinaryPrimitives.ReadInt16LittleEndian(wire.AsSpan(14)));
        Assert.Equal((byte)((1 << 0) | (1 << 2)), wire[16]); // Left + Right
        Assert.Equal((ushort)0x0201, BinaryPrimitives.ReadUInt16LittleEndian(wire.AsSpan(17))); // W + F
        Assert.Equal(TestCrc16(wire.AsSpan(0, 19)), BinaryPrimitives.ReadUInt16LittleEndian(wire.AsSpan(19)));
    }

    private static void WriteFigure(Span<byte> dst, int name, int op, int type, int layer, int color,
        int a, int b, int width, int x, int y, int radius, int endX, int endY)
    {
        dst[0] = (byte)(name & 0xFF);
        dst[1] = (byte)((name >> 8) & 0xFF);
        dst[2] = (byte)((name >> 16) & 0xFF);
        uint config = (uint)(op & 7) | ((uint)(type & 7) << 3) | ((uint)(layer & 15) << 6)
            | ((uint)(color & 15) << 10) | ((uint)(a & 511) << 14) | ((uint)(b & 511) << 23);
        BinaryPrimitives.WriteUInt32LittleEndian(dst[3..], config);
        uint start = (uint)(width & 1023) | ((uint)(x & 2047) << 10) | ((uint)(y & 2047) << 21);
        BinaryPrimitives.WriteUInt32LittleEndian(dst[7..], start);
        uint end = (uint)(radius & 1023) | ((uint)(endX & 2047) << 10) | ((uint)(endY & 2047) << 21);
        BinaryPrimitives.WriteUInt32LittleEndian(dst[11..], end);
    }

    private static void WriteNumberFigure(Span<byte> dst, int name, int op, int type, int layer, int color,
        int fontSize, int width, int x, int y, int rawInt32)
    {
        dst[0] = (byte)(name & 0xFF);
        dst[1] = (byte)((name >> 8) & 0xFF);
        dst[2] = (byte)((name >> 16) & 0xFF);
        uint config = (uint)(op & 7) | ((uint)(type & 7) << 3) | ((uint)(layer & 15) << 6)
            | ((uint)(color & 15) << 10) | ((uint)(fontSize & 511) << 14);
        BinaryPrimitives.WriteUInt32LittleEndian(dst[3..], config);
        uint start = (uint)(width & 1023) | ((uint)(x & 2047) << 10) | ((uint)(y & 2047) << 21);
        BinaryPrimitives.WriteUInt32LittleEndian(dst[7..], start);
        BinaryPrimitives.WriteInt32LittleEndian(dst[11..], rawInt32);
    }

    private static byte[] Build0301Frame(ushort subCmd, ushort sender, ushort receiver, ReadOnlySpan<byte> content)
    {
        int dataLen = 6 + content.Length;
        var frame = new byte[9 + dataLen];
        frame[0] = 0xA5;
        BinaryPrimitives.WriteUInt16LittleEndian(frame.AsSpan(1), (ushort)dataLen);
        frame[3] = 0;
        frame[4] = TestCrc8(frame.AsSpan(0, 4));
        BinaryPrimitives.WriteUInt16LittleEndian(frame.AsSpan(5), 0x0301);
        BinaryPrimitives.WriteUInt16LittleEndian(frame.AsSpan(7), subCmd);
        BinaryPrimitives.WriteUInt16LittleEndian(frame.AsSpan(9), sender);
        BinaryPrimitives.WriteUInt16LittleEndian(frame.AsSpan(11), receiver);
        content.CopyTo(frame.AsSpan(13));
        BinaryPrimitives.WriteUInt16LittleEndian(frame.AsSpan(frame.Length - 2), TestCrc16(frame.AsSpan(0, frame.Length - 2)));
        return frame;
    }

    private static byte TestCrc8(ReadOnlySpan<byte> bytes)
    {
        int crc = 0xff;
        foreach (byte value in bytes)
        {
            crc ^= value;
            for (int bit = 0; bit < 8; bit++) crc = (crc >> 1) ^ ((crc & 1) * 0x8c);
        }
        return (byte)crc;
    }

    private static ushort TestCrc16(ReadOnlySpan<byte> bytes)
    {
        int crc = 0xffff;
        foreach (byte value in bytes)
        {
            crc ^= value;
            for (int bit = 0; bit < 8; bit++) crc = (crc >> 1) ^ ((crc & 1) * 0x8408);
        }
        return (ushort)crc;
    }

    [Fact]
    public void CanMotor_EncoderQuantization_StaysWithinStrictBoundsAtNegativeZeroEpsilon()
    {
        var djiSpec = new MotorSpec("DJI_CURRENT", MaxTorqueNm: 3.0, MaxCurrentA: 20.0,
            Inertia: 0.001, ResistanceOhm: 0.2, Viscosity: 0.01, RawCurrent: 16384);
        var djiMotor = new CanMotor(
            new MotorBinding("wheel_l", "wheel_l", "down", "can1", "M3508", 0x200, 0x201, "chassis"),
            djiSpec);

        var rmdSpec = new MotorSpec("RMD", MaxTorqueNm: 10.0, MaxCurrentA: 20.0,
            Inertia: 0.002, ResistanceOhm: 0.3, Viscosity: 0.01);
        var rmdMotor = new CanMotor(
            new MotorBinding("leg_l", "leg_l", "down", "can1", "RMD_X8", 0x141, 0x141, "chassis"),
            rmdSpec);
        // Select RMD 0x94 (single-turn encoder angle query)
        byte[] rmdReadAngle = [0x94, 0, 0, 0, 0, 0, 0, 0];
        Assert.True(rmdMotor.Receive(new CanFrame(0x141, rmdReadAngle)));

        double[] edgeAngles =
        [
            -1e-17,
            -1e-16,
            -1e-12,
            0.0,
            1e-17,
            Math.Tau - 1e-17,
            Math.Tau,
            -Math.Tau - 1e-17,
            10.0 * Math.Tau - 1e-17,
            Math.Tau * (8191.999999 / 8192.0)
        ];

        foreach (double angle in edgeAngles)
        {
            djiMotor.Step(angleRad: angle, speedRadS: 0, voltage: 24.0, powered: true, dt: 0.001);
            var djiFrame = djiMotor.Feedback(1000);
            ushort djiTicks = BinaryPrimitives.ReadUInt16BigEndian(djiFrame.Data[..2]);
            Assert.InRange(djiTicks, (ushort)0, (ushort)8191);

            rmdMotor.Step(angleRad: angle, speedRadS: 0, voltage: 24.0, powered: true, dt: 0.001);
            var rmdFrame = rmdMotor.Feedback(1000);
            Assert.Equal((byte)0x94, rmdFrame.Data[0]);
            ushort rmdTicks = BinaryPrimitives.ReadUInt16LittleEndian(rmdFrame.Data[6..]);
            Assert.InRange(rmdTicks, (ushort)0, (ushort)35999);
        }

        // Explicitly verify -1e-17 wraps cleanly to 0 (never 8192 or 36000)
        djiMotor.Step(angleRad: -1e-17, speedRadS: 0, voltage: 24.0, powered: true, dt: 0.001);
        Assert.Equal((ushort)0, BinaryPrimitives.ReadUInt16BigEndian(djiMotor.Feedback(2000).Data[..2]));

        rmdMotor.Step(angleRad: -1e-17, speedRadS: 0, voltage: 24.0, powered: true, dt: 0.001);
        Assert.Equal((ushort)0, BinaryPrimitives.ReadUInt16LittleEndian(rmdMotor.Feedback(2000).Data[6..]));
    }

    [Fact]
    public void RobotMatchUnitState_42mmHeroReserveAmmo_AppliesTenToOneCaliberConversion()
    {
        var running7v7 = new MatchStateSnapshot(Phase: MatchPhase.Running) { Format = MatchFormat.Rmuc7v7 };

        var heroBelow10 = new RobotMatchUnitState(RobotSlotId.Red1Heavy, 500, 500, IsOnline: true)
        {
            AllowedAmmo = 0,
            ReserveAmmo = 9
        };
        Assert.True(heroBelow10.IsHeavy);
        Assert.Equal(0L, heroBelow10.AvailableAmmo);
        Assert.False(heroBelow10.HasShooterPower(running7v7));

        var heroAt10 = heroBelow10 with { ReserveAmmo = 10 };
        Assert.Equal(1L, heroAt10.AvailableAmmo);
        Assert.True(heroAt10.HasShooterPower(running7v7));

        var blueHero = new RobotMatchUnitState(RobotSlotId.Blue1Heavy, 500, 500, IsOnline: true)
        {
            AllowedAmmo = 2,
            ReserveAmmo = 25
        };
        Assert.True(blueHero.IsHeavy);
        Assert.Equal(4L, blueHero.AvailableAmmo);
        Assert.True(blueHero.HasShooterPower(running7v7));

        var infantry = new RobotMatchUnitState(RobotSlotId.Red3Infantry, 200, 200, IsOnline: true)
        {
            AllowedAmmo = 0,
            ReserveAmmo = 9
        };
        Assert.False(infantry.IsHeavy);
        Assert.Equal(9L, infantry.AvailableAmmo);
        Assert.True(infantry.HasShooterPower(running7v7));
    }

    private static Dictionary<int, List<byte[]>> ParseUartFrames(List<SerialPacket> packets)
    {
        var stream = packets.SelectMany(p => p.Data).ToArray();
        var result = new Dictionary<int, List<byte[]>>();
        int i = 0;
        while (i + 9 <= stream.Length)
        {
            if (stream[i] != 0xA5) { i++; continue; }
            int dataLen = BinaryPrimitives.ReadUInt16LittleEndian(stream.AsSpan(i + 1));
            int totalLen = dataLen + 9;
            if (i + totalLen > stream.Length || stream[i + 4] != TestCrc8(stream.AsSpan(i, 4)))
            {
                i++;
                continue;
            }
            var frame = stream.AsSpan(i, totalLen);
            if (BinaryPrimitives.ReadUInt16LittleEndian(frame[^2..]) != TestCrc16(frame[..^2]))
            {
                i++;
                continue;
            }
            int cmd = BinaryPrimitives.ReadUInt16LittleEndian(frame[5..]);
            if (!result.TryGetValue(cmd, out var list))
                result[cmd] = list = [];
            list.Add(frame.Slice(7, dataLen).ToArray());
            i += totalLen;
        }
        return result;
    }

    private static async Task SendEnvelopeAsync(ClientWebSocket ws, string id, string type, object payload)
    {
        var json = JsonSerializer.Serialize(new { id, type, payload }, EngineJson.Options);
        await ws.SendAsync(Encoding.UTF8.GetBytes(json), WebSocketMessageType.Text, true, CancellationToken.None);
    }

    private static async Task<IncomingEngineEnvelope> ReceiveEnvelopeAsync(ClientWebSocket ws, TimeSpan timeout)
    {
        using var cts = new CancellationTokenSource(timeout);
        var buf = new byte[65536];
        using var ms = new MemoryStream();
        while (true)
        {
            var res = await ws.ReceiveAsync(buf, cts.Token);
            ms.Write(buf, 0, res.Count);
            if (res.EndOfMessage) break;
        }
        return JsonSerializer.Deserialize<IncomingEngineEnvelope>(ms.ToArray(), EngineJson.Options)!;
    }

    private static async Task<IncomingEngineEnvelope> ReceiveTypeAsync(ClientWebSocket ws, string expectedType, Func<IncomingEngineEnvelope, bool> predicate)
    {
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (DateTime.UtcNow < deadline)
        {
            var env = await ReceiveEnvelopeAsync(ws, deadline - DateTime.UtcNow);
            if (env.Type == expectedType && predicate(env)) return env;
        }
        throw new TimeoutException($"Timed out waiting for WS message '{expectedType}'.");
    }
}
