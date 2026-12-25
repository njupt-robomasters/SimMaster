namespace SimMaster.Core;

/// <summary>Only vehicle tuning is shared. Bindings, firmware and presentation stay local.</summary>
public sealed record RobotParameters
{
    public float DirectControlMoveSpeedMps { get; init; } = AppSettings.DefaultDirectControlMoveSpeedMps;
    public float DirectControlSpinRateRadS { get; init; } = AppSettings.DefaultDirectControlSpinRateRadS;
    public float DirectControlMoveAccelMps2 { get; init; } = AppSettings.DefaultDirectControlMoveAccelMps2;
    public float DirectControlSpinAccelRadS2 { get; init; } = AppSettings.DefaultDirectControlSpinAccelRadS2;
    public float JumpHeightM { get; init; } = AppSettings.DefaultJumpHeightM;
    public double WheelFriction { get; init; } = AppSettings.DefaultWheelFriction;
    public bool SuperCapEnabled { get; init; } = true;
    public bool ChassisUnlimitedPower { get; init; }
    public float ProjectileMuzzleSpeedMps { get; init; } = AppSettings.DefaultProjectileMuzzleSpeedMps;
    public float DirectControlFireRateHz { get; init; } = AppSettings.DefaultDirectControlFireRateHz;
    public float ProjectileSpeedRangeMps { get; init; } = 1f;
    public int DispersionDistanceM { get; init; } = 10;
    public bool DirectControlHeatProtectionEnabled { get; init; } = true;
    public AutoAimMode AutoAimMode { get; init; } = AutoAimMode.Enemy;
    public float AutoAimFovDeg { get; init; } = AppSettings.DefaultAutoAimFovDeg;
    public double SupplyVoltage { get; init; } = AppSettings.DefaultSupplyVoltage;
    public double BatteryResistanceMilliOhm { get; init; } = AppSettings.DefaultBatteryResistanceMilliOhm;

    public static RobotParameters From(AppSettings settings) => new RobotParameters
    {
        DirectControlMoveSpeedMps = settings.DirectControlMoveSpeedMps,
        DirectControlSpinRateRadS = settings.DirectControlSpinRateRadS,
        DirectControlMoveAccelMps2 = settings.DirectControlMoveAccelMps2,
        DirectControlSpinAccelRadS2 = settings.DirectControlSpinAccelRadS2,
        JumpHeightM = settings.JumpHeightM,
        WheelFriction = settings.WheelFriction,
        SuperCapEnabled = settings.SuperCapEnabled,
        ChassisUnlimitedPower = settings.ChassisUnlimitedPower,
        ProjectileMuzzleSpeedMps = settings.ProjectileMuzzleSpeedMps,
        DirectControlFireRateHz = settings.DirectControlFireRateHz,
        ProjectileSpeedRangeMps = settings.ProjectileSpeedRangeMps,
        DispersionDistanceM = settings.DispersionDistanceM,
        DirectControlHeatProtectionEnabled = settings.DirectControlHeatProtectionEnabled,
        AutoAimMode = settings.AutoAimMode,
        AutoAimFovDeg = settings.AutoAimFovDeg,
        SupplyVoltage = settings.SupplyVoltage,
        BatteryResistanceMilliOhm = settings.BatteryResistanceMilliOhm,
    }.Normalize();

    public RobotParameters Normalize() => this with
    {
        DirectControlMoveSpeedMps = AppSettings.NormalizeDirectControlMoveSpeedMps(DirectControlMoveSpeedMps),
        DirectControlSpinRateRadS = AppSettings.NormalizeDirectControlSpinRateRadS(DirectControlSpinRateRadS),
        DirectControlMoveAccelMps2 = AppSettings.NormalizeDirectControlMoveAccelMps2(DirectControlMoveAccelMps2),
        DirectControlSpinAccelRadS2 = AppSettings.NormalizeDirectControlSpinAccelRadS2(DirectControlSpinAccelRadS2),
        JumpHeightM = AppSettings.NormalizeJumpHeightM(JumpHeightM),
        WheelFriction = AppSettings.NormalizeWheelFriction(WheelFriction),
        ProjectileMuzzleSpeedMps = AppSettings.NormalizeProjectileMuzzleSpeedMps(ProjectileMuzzleSpeedMps),
        DirectControlFireRateHz = AppSettings.NormalizeDirectControlFireRateHz(DirectControlFireRateHz),
        ProjectileSpeedRangeMps = AppSettings.NormalizeProjectileSpeedRangeMps(ProjectileSpeedRangeMps),
        DispersionDistanceM = Math.Clamp(DispersionDistanceM, 0, 20),
        AutoAimMode = Enum.IsDefined(AutoAimMode) ? AutoAimMode : AutoAimMode.Enemy,
        AutoAimFovDeg = AppSettings.NormalizeAutoAimFovDeg(AutoAimFovDeg),
        SupplyVoltage = AppSettings.NormalizeSupplyVoltage(SupplyVoltage),
        BatteryResistanceMilliOhm = AppSettings.NormalizeBatteryResistanceMilliOhm(BatteryResistanceMilliOhm),
    };

    public void ApplyTo(AppSettings settings)
    {
        var next = Normalize();
        settings.DirectControlMoveSpeedMps = next.DirectControlMoveSpeedMps;
        settings.DirectControlSpinRateRadS = next.DirectControlSpinRateRadS;
        settings.DirectControlMoveAccelMps2 = next.DirectControlMoveAccelMps2;
        settings.DirectControlSpinAccelRadS2 = next.DirectControlSpinAccelRadS2;
        settings.JumpHeightM = next.JumpHeightM;
        settings.WheelFriction = next.WheelFriction;
        settings.SuperCapEnabled = next.SuperCapEnabled;
        settings.ChassisUnlimitedPower = next.ChassisUnlimitedPower;
        settings.ProjectileMuzzleSpeedMps = next.ProjectileMuzzleSpeedMps;
        settings.DirectControlFireRateHz = next.DirectControlFireRateHz;
        settings.ProjectileSpeedRangeMps = next.ProjectileSpeedRangeMps;
        settings.DispersionDistanceM = next.DispersionDistanceM;
        settings.DirectControlHeatProtectionEnabled = next.DirectControlHeatProtectionEnabled;
        settings.AutoAimMode = next.AutoAimMode;
        settings.AutoAimFovDeg = next.AutoAimFovDeg;
        settings.SupplyVoltage = next.SupplyVoltage;
        settings.BatteryResistanceMilliOhm = next.BatteryResistanceMilliOhm;
    }
}
