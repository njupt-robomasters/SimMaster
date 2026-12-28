using SimMaster.Core;
using SimMaster.Physics;

namespace SimMaster.Mcu;

/// <summary>One tick samples the mechanism, exchanges one emulator quantum and advances the same MuJoCo world.</summary>
public sealed class RobotHardware : IDisposable
{
    public const int RadioPeriodUs = 14000;
    private const double Dt = .001;
    private readonly IMcuEmulatorSession session;
    private readonly Action<long, IReadOnlyList<BusFrame>> advance;
    private readonly record struct StepInputs(PowerControlProfile Policy, bool Chassis, bool Connected,
        double Voltage, double ResistanceMilliOhm, double Friction);
    private StepInputs step;
    private MujocoArenaPhysicsWorld world;
    private long solvedUs;
    internal object WorldGate { get; init; } = new();
    private readonly RobotSlotId slot;
    private readonly string profileId;
    private readonly CancellationToken ownership;
    private double worldEpoch;
    private readonly CanMotor[] motors;
    private readonly List<(CanMotor Motor, int Joint)> direct = [];
    private readonly List<(FiveBarBinding Leg, int Hip, int Knee, CanMotor A, CanMotor E)> legs = [];
    private readonly List<CanMotor> rotors = [];
    private readonly FiveBarPose[] poses;
    private BatterySnapshot battery;
    private Vt13State radioFrame;
    private readonly List<(string Board, string Peripheral)> receivers = [];
    private readonly ImuSensor[] sensors;
    private readonly BoardImu[] samples;
    private readonly List<BusFrame> can = new(24);
    private readonly List<SerialPacket> serial = new(4);
    private readonly double[] angles, speeds, torques;
    private readonly ChassisEnergy energy = new();
    private readonly CapacitorBinding? capBus;
    private readonly SuperCapacitor? cap;
    private readonly Launcher? launcher;
    private float? lastShotSpeedMps;
    private readonly CanMotor? left, right, feeder;
    private IReadOnlyList<BoardStatus> boards = [];
    private double lastFriction = double.NaN;
    private bool disposed;
    public long TimeUs { get; private set; }
    public IReadOnlyList<CdcChannel> Cdc => session.Cdc;
    public RefereeLink Referee { get; }
    public BallisticDispersion Dispersion { get; set; }
    public event Action<System.Numerics.Vector3, System.Numerics.Vector3>? Fired;
    public float SpeedMps => launcher?.SpeedMps ?? 0;
    public float RateHz => launcher?.RateHz ?? 0;

    public void ResetEnergy()
    {
        energy.Reset();
        cap?.MaintainFullCharge();
    }

    public RobotHardware(IMcuEmulatorSession session, EcuPackage ecu, RobotPackageDescriptor package,
        MujocoArenaPhysicsWorld world, RobotSlotId slot, CancellationToken ownership = default)
    {
        this.session = session;
        advance = AdvancePhysics;
        this.world = world;
        worldEpoch = world.SimulationSeconds;
        session.CdcEpochNs = (long)Math.Round(worldEpoch * 1e9);
        this.slot = slot;
        profileId = package.ProfileId;
        this.ownership = ownership;
        var config = ecu.Manifest;
        var referee = config.Referee;
        Referee = new(referee.Type, referee.BoardId, referee.Peripheral, referee.RxId, referee.TxId);
        sensors = config.Boards.Select(board => new ImuSensor(board)).ToArray();
        samples = new BoardImu[sensors.Length];
        foreach (var board in config.Boards)
            foreach (var (name, device) in board.SerialBindings)
                if (device == "VT13") receivers.Add((board.BoardId, name));

        var joints = package.SyncJoints.Select((name, id) => (name, id)).ToDictionary(x => x.name, x => x.id);
        angles = new double[joints.Count];
        speeds = new double[joints.Count];
        torques = new double[joints.Count];
        motors = config.Actuators.Select(m => new CanMotor(m, ecu.Motors[m.MotorType])).ToArray();
        foreach (var motor in motors)
        {
            if (motor.Binding.Transmission != null) continue;
            if (joints.TryGetValue(motor.Binding.Joint, out int id)) direct.Add((motor, id));
            else if (motor.Binding.PowerPort == "shooter") rotors.Add(motor);
            else throw new InvalidDataException($"Missing joint {motor.Binding.Joint} in {package.ProfileId}");
        }
        foreach (var leg in config.Transmissions ?? [])
        {
            CanMotor Input(string axis) => motors.Single(m => m.Binding.Transmission == leg.Name && m.Binding.TransmissionInput == axis);
            legs.Add((leg, joints[leg.Hip], joints[leg.Knee], Input("A"), Input("E")));
        }
        poses = new FiveBarPose[legs.Count];
        capBus = config.SuperCap;
        if (capBus != null) cap = new SuperCapacitor(ecu.SuperCaps[capBus.Model]);
        if (config.Launcher is { } binding)
        {
            launcher = new Launcher(binding);
            left = motors.Single(m => m.Binding.Name == binding.Left);
            right = motors.Single(m => m.Binding.Name == binding.Right);
            feeder = motors.Single(m => m.Binding.Name == binding.Feeder);
        }
    }

    // Called under WorldGate between solver accesses. An emulator response may
    // still be in flight, so use the time already integrated by the solver.
    internal void RebindWorld(MujocoArenaPhysicsWorld next)
    {
        world = next;
        worldEpoch = next.SimulationSeconds - solvedUs / 1_000_000.0;
        session.CdcEpochNs = (long)Math.Round(worldEpoch * 1e9);
        lastFriction = double.NaN;
    }

    private void ConfigureTires(double friction)
    {
        if (lastFriction == friction) return;
        world.ConfigureHardware(slot, true, friction, ownership);
        lastFriction = friction;
    }

    public int Tick(RefereeState state, PowerControlProfile policy, Vt13State remote,
        double voltage = AppSettings.DefaultSupplyVoltage, double friction = AppSettings.DefaultWheelFriction,
        double resistanceMilliOhm = AppSettings.DefaultBatteryResistanceMilliOhm)
    {
        ObjectDisposedException.ThrowIf(disposed, this);
        lock (WorldGate)
        {
            ConfigureTires(friction);
            for (int i = 0; i < sensors.Length; i++) samples[i] = sensors[i].Read(world, slot);
            world.ReadJointState(slot, angles, speeds);
        }
        can.Clear();
        serial.Clear();
        if (TimeUs % RadioPeriodUs == 0)
        {
            radioFrame = remote;
            if (!remote.Disconnected)
                foreach (var (board, peripheral) in receivers) serial.Add(new(board, peripheral, remote.Encode()));
        }
        var previous = energy.State;
        bool unlimited = !policy.Enabled;
        if (unlimited) cap?.MaintainFullCharge();
        var ports = state.Ports with { Chassis = state.Ports.Chassis && (unlimited || previous.CutSeconds <= 0) };
        double buffer = unlimited ? ChassisEnergy.BufferCapacity : previous.BufferJ;
        Referee.Update(state, TimeUs, serial, can,
            new RefereePower(ports, unlimited ? ushort.MaxValue : state.PowerLimitW, buffer));
        SampleMechanism(ports);
        bool connected = policy.SuperCapEnabled && ports.Chassis && capBus != null;
        if (!connected) cap?.Bypass(buffer);
        foreach (var motor in motors) motor.Advance(TimeUs + 1000, can);
        if (connected && TimeUs % cap!.FeedbackPeriodUs == 0)
            can.Add(new(capBus!.BoardId, capBus.CanBus, cap.Feedback(TimeUs)));
        // Step invokes the physics callback synchronously on the sole tick owner.
        step = new(policy, ports.Chassis, connected, voltage, resistanceMilliOhm, friction);
        var tick = session.Step(samples, serial, can, advance);
        TimeUs = tick.TimeUs;
        boards = tick.Boards;
        foreach (var packet in tick.Serial) Referee.Receive(packet, TimeUs);
        if (launcher == null) return 0;
        int shots = launcher.Advance(left!.Actual.SpeedRadS, right!.Actual.SpeedRadS,
            feeder!.Actual.SpeedRadS * Dt, ports.Shooter, Dt,
            allowCoast: state.Match.Phase == MatchPhase.Running && state.Unit is
                { IsAlive: true, IsLoggedOut: false, IsFireLocked: false, AvailableAmmo: <= 0 });
        for (int i = 0; i < shots; i++)
        {
            (System.Numerics.Vector3 Position, System.Numerics.Vector3 Forward) muzzle;
            lock (WorldGate) muzzle = world.ReadMuzzle(slot);
            var velocity = Dispersion.SampleVelocity(muzzle.Forward, SpeedMps, Random.Shared);
            var shotSpeed = velocity.Length();
            lastShotSpeedMps = shotSpeed;
            Referee.TriggerShot(shotSpeed, (int)Math.Round(RateHz), TimeUs);
            Fired?.Invoke(muzzle.Position, velocity);
        }
        return shots;
    }

    private void AdvancePhysics(long endUs, IReadOnlyList<BusFrame> frames)
    {
        var (policy, chassis, connected, voltage, resistanceMilliOhm, friction) = step;
        for (int i = 0; i < frames.Count; i++)
        {
            var frame = frames[i];
            Referee.Receive(frame, endUs);
            if (connected && frame.BoardId == capBus!.BoardId && frame.Bus == capBus.CanBus) cap!.Receive(frame.Frame);
            foreach (var motor in motors)
                if (frame.BoardId == motor.Binding.BoardId && frame.Bus == motor.Binding.CanBus) motor.Receive(frame.Frame);
        }
        foreach (var motor in motors) motor.ResolveCommand();
        battery = BatteryBus.Step(motors, connected ? cap : null, voltage, resistanceMilliOhm,
            policy.MaxPowerW, Dt, out double load);
        if (!policy.Enabled && connected) cap!.MaintainFullCharge();
        ApplyTorques();
        energy.Settle(load, policy, cap?.EnergyJ ?? 0, cap?.CapacityJ ?? 0, chassis ? 1 : 0, Dt);
        lock (WorldGate)
        {
            ConfigureTires(friction);
            world.StepHardware(slot, torques, worldEpoch, endUs, ownership);
            solvedUs = endUs;
        }
    }

    private void SampleMechanism(PowerPorts ports)
    {
        foreach (var (motor, joint) in direct)
        {
            motor.Sample(angles[joint], speeds[joint], ports.Supplies(motor.Binding.PowerPort), Dt);
        }
        int index = 0;
        foreach (var (leg, hip, knee, a, e) in legs)
        {
            var pose = FiveBarPose.Solve(leg, angles[hip], angles[knee]);
            var velocity = pose.Speeds(speeds[hip], speeds[knee]);
            poses[index++] = pose;
            a.Sample(pose.AngleA, velocity.A, ports.Supplies(a.Binding.PowerPort), Dt);
            e.Sample(pose.AngleE, velocity.E, ports.Supplies(e.Binding.PowerPort), Dt);
        }
        foreach (var rotor in rotors) rotor.Sample(rotor.Actual.AngleRad, rotor.Actual.SpeedRadS, ports.Shooter, Dt);
    }

    private void ApplyTorques()
    {
        foreach (var (motor, joint) in direct) torques[joint] = motor.Actual.TorqueNm;
        for (int i = 0; i < legs.Count; i++)
        {
            var (_, hip, knee, a, e) = legs[i];
            (torques[hip], torques[knee]) = poses[i].Torques(a.Actual.TorqueNm, e.Actual.TorqueNm);
        }
        foreach (var rotor in rotors) rotor.IntegrateRotor(battery.VoltageV, Dt);
    }

    public McuSnapshot Snapshot() => new(TimeUs, boards, motors.Select(m => m.Snapshot()).ToArray(),
        Referee.Diagnostics, Referee.Graphics, energy.State, SpeedMps, RateHz, launcher?.Shots ?? 0,
        cap?.VirtualBufferJ ?? energy.State.BufferJ)
    {
        LastShotSpeedMps = lastShotSpeedMps,
        Battery = battery,
        ProfileId = profileId,
        Capacitor = cap?.Snapshot() ?? default,
        RadioFrame = radioFrame
    };

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        lock (WorldGate) world.ConfigureHardware(slot, false, ownership: ownership);
    }
}
