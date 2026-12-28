using SimMaster.Engine.Protocol;
using SimMaster.Mcu;
using SimMaster.Physics;
using static SimMaster.Engine.Services.McuHilBridgeSupport;

namespace SimMaster.Engine.Services;

/// <summary>Only the publish loop owns this cache. The scope queue and the
/// pose payload can share the same immutable 100 Hz hardware sample.</summary>
internal sealed class McuPosePublisher
{
    private McuSnapshot? _latest;
    private McuEnergyTelemetryDto? _energy;
    private McuBatteryTelemetryDto? _battery;
    private McuCapacitorTelemetryDto? _capacitor;
    private McuMotorTelemetryDto[]? _motors;
    private IReadOnlyList<RefereeGraphic>? _graphicsSource;
    private IReadOnlyList<SightGraphicPrimitiveDto>? _graphics;

    private static McuMotorTelemetryDto[] MapMotors(IReadOnlyList<MotorDiagnostic> motors)
    {
        var result = new McuMotorTelemetryDto[motors.Count];
        for (int i = 0; i < result.Length; i++) result[i] = MapMotor(motors[i]);
        return result;
    }

    private void Refresh(McuSnapshot? snap)
    {
        if (ReferenceEquals(snap, _latest)) return;
        _latest = snap;
        _energy = snap is null ? null : MapEnergy(snap);
        _battery = snap is null ? null : MapBattery(snap);
        _capacitor = snap is null ? null : MapCapacitor(snap);
        _motors = snap is null ? null : MapMotors(snap.Motors);
        var graphics = snap?.Graphics;
        if (ReferenceEquals(graphics, _graphicsSource)) return;
        _graphicsSource = graphics;
        _graphics = graphics is null ? null : graphics.Count == 0 ? [] :
            new PoseGraphics(graphics.Select(static g => new SightGraphicPrimitiveDto(
                Name: unchecked((uint)g.Name),
                Type: g.Type,
                Layer: g.Layer,
                Color: g.Color,
                Width: g.Width,
                X: g.X,
                Y: g.Y,
                EndX: g.EndX,
                EndY: g.EndY,
                Radius: g.Radius,
                StartAngle: g.StartAngle,
                EndAngle: g.EndAngle,
                FontSize: g.FontSize,
                Text: g.Text ?? string.Empty)).ToArray());
    }

    private static McuEnergyTelemetryDto MapEnergy(McuSnapshot snap) =>
        new McuEnergyTelemetryDto(
                PowerW: FiniteOrZero(snap.Energy.PowerW),
                BufferJ: FiniteOrZero(snap.Energy.BufferJ),
                CapacitorJ: FiniteOrZero(snap.Energy.CapacitorJ),
                CapacityJ: FiniteOrZero(snap.Energy.CapacityJ),
                ThrustScale: FiniteOrZero(snap.Energy.ThrustScale),
                CutSeconds: FiniteNonNeg(snap.Energy.CutSeconds),
                CapacitorEnabled: snap.Energy.CapacitorEnabled,
                LimitEnabled: snap.Energy.LimitEnabled,
                LimitW: FiniteNonNeg(snap.Energy.LimitW));

    private static McuBatteryTelemetryDto MapBattery(McuSnapshot snap) =>
        new McuBatteryTelemetryDto(
                OpenCircuitV: FiniteOrZero(snap.Battery.OpenCircuitV),
                ResistanceMilliOhm: FiniteOrZero(snap.Battery.ResistanceMilliOhm),
                VoltageV: FiniteOrZero(snap.Battery.VoltageV),
                CurrentA: FiniteOrZero(snap.Battery.CurrentA),
                DropV: FiniteOrZero(snap.Battery.DropV),
                PowerW: FiniteOrZero(snap.Battery.PowerW));

    private static McuCapacitorTelemetryDto MapCapacitor(McuSnapshot snap) =>
        new McuCapacitorTelemetryDto(
                Connected: snap.Capacitor.Connected,
                ConverterEnabled: snap.Capacitor.ConverterEnabled,
                BusVoltageV: FiniteOrZero(snap.Capacitor.BusVoltageV),
                BusCurrentA: FiniteOrZero(snap.Capacitor.BusCurrentA),
                OutputCurrentA: FiniteOrZero(snap.Capacitor.OutputCurrentA),
                TerminalV: FiniteOrZero(snap.Capacitor.TerminalV),
                OpenCircuitV: FiniteOrZero(snap.Capacitor.OpenCircuitV),
                CurrentA: FiniteOrZero(snap.Capacitor.CurrentA),
                EnergyJ: FiniteOrZero(snap.Capacitor.EnergyJ),
                CapacityJ: FiniteOrZero(snap.Capacitor.CapacityJ),
                VirtualBufferJ: FiniteOrZero(snap.Capacitor.VirtualBufferJ),
                TargetPowerW: FiniteOrZero(snap.Capacitor.TargetPowerW));

    private static McuMotorTelemetryDto MapMotor(MotorDiagnostic m) =>
        new McuMotorTelemetryDto(
                m.Binding.Name, m.Binding.BoardId, m.Binding.CanBus, m.Online, m.Powered,
                m.Actual.AngleRad, m.Actual.SpeedRadS, m.Actual.TorqueNm, m.TargetTorqueNm, m.CommandHz, m.FeedbackHz);

    private List<McuScopeSampleDto>? ReadScope(McuSimulation sim, long throughUs)
    {
        List<McuScopeSampleDto>? batch = null;
        // The worker can cross the next 10 ms boundary while we serialize the outer pose.
        // Leave future samples queued for the next snapshot, including during cold start.
        while (sim.ScopeFrames.TryPeek(out var head) && head.Snapshot.TimeUs <= throughUs &&
               sim.ScopeFrames.TryRead(out var frame))
        {
            var (snap, pose) = frame;
            bool same = ReferenceEquals(snap, _latest);
            batch ??= [];
            batch.Add(new McuScopeSampleDto(snap.TimeUs,
                new(pose.PositionMj.X, pose.PositionMj.Y, pose.PositionMj.Z),
                new(pose.OrientationMj.X, pose.OrientationMj.Y, pose.OrientationMj.Z, pose.OrientationMj.W),
                new(pose.LinearVelocityMj.X, pose.LinearVelocityMj.Y, pose.LinearVelocityMj.Z),
                new(pose.AngularVelocityMj.X, pose.AngularVelocityMj.Y, pose.AngularVelocityMj.Z),
                pose.GimbalWorldYawRad, pose.GimbalPitchRad, same ? _motors! : MapMotors(snap.Motors),
                same ? _energy! : MapEnergy(snap), same ? _battery! : MapBattery(snap),
                same ? _capacitor! : MapCapacitor(snap), snap.RateHz, snap.LastShotSpeedMps, snap.Shots));
        }
        return batch;
    }

    public McuHilPosePayload BuildPosePayload(
        HilRobotPoseSnapshot pose,
        McuSimulation sim,
        McuSnapshot? snap,
        double localScale,
        double systemCpuPct,
        string phase,
        string debugBoard,
        int openOcdGdbPort,
        IReadOnlyList<McuBoardTelemetryDto> boards,
        List<HilShotEventDto>? shots)
    {
        double loadPct = double.IsFinite(sim.CpuLoadPct) && sim.CpuLoadPct >= 0 ? sim.CpuLoadPct : 0.0;
        double hostCpu = double.IsFinite(systemCpuPct) && systemCpuPct >= 0 ? Math.Round(systemCpuPct, 1) : 0.0;
        bool gdbEnabled = !string.IsNullOrEmpty(debugBoard);
        Refresh(snap);

        return new(
            Running: sim.IsRunning,
            RobotId: pose.RobotId,
            ProfileId: pose.ProfileId,
            ArenaId: pose.ArenaId,
            SimTimeSec: pose.SimTimeSec,
            McuTimeUs: snap?.TimeUs ?? 0,
            LocalRobotTimeScale: localScale,
            Position: new Vec3Dto(pose.PositionMj.X, pose.PositionMj.Y, pose.PositionMj.Z),
            Orientation: new QuatDto(pose.OrientationMj.X, pose.OrientationMj.Y, pose.OrientationMj.Z, pose.OrientationMj.W),
            LinearVelocity: new Vec3Dto(pose.LinearVelocityMj.X, pose.LinearVelocityMj.Y, pose.LinearVelocityMj.Z),
            AngularVelocity: new Vec3Dto(pose.AngularVelocityMj.X, pose.AngularVelocityMj.Y, pose.AngularVelocityMj.Z),
            GimbalYawRad: pose.GimbalWorldYawRad,
            GimbalPitchRad: pose.GimbalPitchRad,
            Joints: pose.Joints,
            IsGrounded: pose.IsGrounded,
            PhysicsStepMs: pose.LastStepMs,
            CpuLoadPct: loadPct,
            MemoryMb: sim.MemoryMb,
            CircuitBreakerTrips: pose.CircuitBreakerTrips,
            Boards: boards,
            Motors: _motors,
            Shots: shots,
            Error: null,
            SystemCpuPct: hostCpu,
            Phase: phase,
            Rtf: localScale,
            LoadPct: loadPct,
            HostCpuPct: hostCpu,
            CpuUsagePct: hostCpu,
            GdbEnabled: gdbEnabled,
            GdbBoardId: gdbEnabled ? debugBoard : null,
            GdbPort: gdbEnabled ? openOcdGdbPort : 0,
            CustomUiGraphics: _graphics,
            Energy: _energy,
            Battery: _battery,
            Capacitor: _capacitor,
            LauncherSpeedMps: snap is not null && float.IsFinite(snap.SpeedMps) ? snap.SpeedMps : null,
            LauncherRateHz: snap is not null && float.IsFinite(snap.RateHz) ? snap.RateHz : null,
            LastShotSpeedMps: snap?.LastShotSpeedMps is { } lastSpeed && float.IsFinite(lastSpeed) ? lastSpeed : null,
            Backend: sim.Backend, ScopeSamples: ReadScope(sim, snap?.TimeUs ?? 0));
    }
}
