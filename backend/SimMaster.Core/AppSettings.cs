namespace SimMaster.Core;

public enum AutoAimMode { Off, Enemy, Both }
public enum AppLanguage { Auto, ZhCn, EnUs }

/// <summary>
/// Shared vehicle physics and MCU electrical default constants and range normalizers.
/// </summary>
public static class AppSettings
{
    public const float MinDirectControlMoveSpeedMps = 0f;
    public const float MaxDirectControlMoveSpeedMps = 6.0f;
    public const float DefaultDirectControlMoveSpeedMps = 3.5f;

    public const float MinDirectControlSpinRateRadS = 0f;
    public const float MaxDirectControlSpinRateRadS = 25.0f;
    public const float DefaultDirectControlSpinRateRadS = 12.5f;

    public const float MinDirectControlMoveAccelMps2 = 1f;
    public const float MaxDirectControlMoveAccelMps2 = 50f;
    public const float DefaultDirectControlMoveAccelMps2 = 24f;

    public const float MinDirectControlSpinAccelRadS2 = 5f;
    public const float MaxDirectControlSpinAccelRadS2 = 300f;
    public const float DefaultDirectControlSpinAccelRadS2 = 100f;

    public const float DefaultJumpHeightM = .4f;

    public const float MinProjectileMuzzleSpeedMps = 10.0f;
    public const float MaxProjectileMuzzleSpeedMps = 35.0f;
    public const float DefaultProjectileMuzzleSpeedMps = 24.0f;

    public const float MinDirectControlFireRateHz = 1.0f;
    public const float MaxDirectControlFireRateHz = 30.0f;
    public const float DefaultDirectControlFireRateHz = 10.0f;

    public const float DefaultAutoAimFovDeg = 45f;
    public const double DefaultWheelFriction = .90;
    public const double DefaultSupplyVoltage = 25.2;
    public const double DefaultBatteryResistanceMilliOhm = 40;

    public static float NormalizeDirectControlMoveSpeedMps(float value) =>
        float.IsFinite(value) ? Math.Clamp(value, MinDirectControlMoveSpeedMps, MaxDirectControlMoveSpeedMps) : DefaultDirectControlMoveSpeedMps;

    public static float NormalizeDirectControlSpinRateRadS(float value) =>
        float.IsFinite(value) ? Math.Clamp(value, MinDirectControlSpinRateRadS, MaxDirectControlSpinRateRadS) : DefaultDirectControlSpinRateRadS;

    public static float NormalizeDirectControlMoveAccelMps2(float value) =>
        float.IsFinite(value) ? Math.Clamp(value, MinDirectControlMoveAccelMps2, MaxDirectControlMoveAccelMps2) : DefaultDirectControlMoveAccelMps2;

    public static float NormalizeDirectControlSpinAccelRadS2(float value) =>
        float.IsFinite(value) ? Math.Clamp(value, MinDirectControlSpinAccelRadS2, MaxDirectControlSpinAccelRadS2) : DefaultDirectControlSpinAccelRadS2;

    public static float NormalizeJumpHeightM(float value) =>
        float.IsFinite(value) ? Math.Clamp(value, 0, 1) : DefaultJumpHeightM;

    public static float NormalizeProjectileSpeedRangeMps(float value) =>
        float.IsFinite(value) ? Math.Clamp(value, 0, 5) : 0;

    public static float NormalizeProjectileMuzzleSpeedMps(float value) =>
        float.IsFinite(value) ? Math.Clamp(value, MinProjectileMuzzleSpeedMps, MaxProjectileMuzzleSpeedMps) : DefaultProjectileMuzzleSpeedMps;

    public static float NormalizeDirectControlFireRateHz(float value) =>
        float.IsFinite(value) ? Math.Clamp(value, MinDirectControlFireRateHz, MaxDirectControlFireRateHz) : DefaultDirectControlFireRateHz;

    public static float NormalizeAutoAimFovDeg(float value) =>
        float.IsFinite(value) ? Math.Clamp(value, 10f, 120f) : DefaultAutoAimFovDeg;

    public static double NormalizeWheelFriction(double value) =>
        double.IsFinite(value) ? Math.Clamp(value, .01, 3) : DefaultWheelFriction;

    public static double NormalizeSupplyVoltage(double value) =>
        double.IsFinite(value) ? Math.Clamp(value, 18, 26) : DefaultSupplyVoltage;

    public static double NormalizeBatteryResistanceMilliOhm(double value) =>
        double.IsFinite(value) ? Math.Clamp(value, 0, 100) : DefaultBatteryResistanceMilliOhm;
}
