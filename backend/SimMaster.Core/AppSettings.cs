using L = SimMaster.Core.LocalizationService;
using SimMaster.Referee;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace SimMaster.Core;

public enum AutoAimMode { Off, Enemy, Both }
public enum AppLanguage { Auto, ZhCn, EnUs }
public enum CameraDirection { Forward, Reverse }
public enum DecodeMode { Auto, Hardware, Software }
public enum TransmissionChannel { None, Auto, Channel1, Channel2, Channel3, Channel4 }
public enum InputSource { Official, Custom }

public sealed class AppSettings
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        Converters = { new LogLevelConverter(), new JsonStringEnumConverter(allowIntegerValues: false) }
    };

    private sealed class LogLevelConverter : JsonConverter<LogLevel>
    {
        public override LogLevel Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options) =>
            reader.TokenType == JsonTokenType.String && CliOptions.TryParseLogLevel(reader.GetString(), out var level)
                ? level : throw new JsonException("Invalid log level");

        public override void Write(Utf8JsonWriter writer, LogLevel value, JsonSerializerOptions options) =>
            writer.WriteStringValue(value.ToString());
    }

    public AppLanguage Language { get; set; } = AppLanguage.Auto;
    public RenderSettings Render { get; set; } = new();
    public SensorSettings Sensors { get; set; } = new();
    public ArenaMapId MenuBackgroundMap { get; set; } = ArenaMapId.Arena7v7;
    public string LanIdentitySecret { get; set; } = string.Empty;
    public string PlayerRemark { get; set; } = string.Empty;
    public RobotSlotId LastRobotSlot { get; set; } = RobotSlotId.Red3Infantry;

    public RobotSlotId PreferredSlot(ArenaMapId map) =>
        RobotRoster2027.GetLoginableSlotsForMap(map).Contains(LastRobotSlot) ? LastRobotSlot : RobotSlotId.Red3Infantry;

    public string CustomRoomName { get; set; } = string.Empty;
    public List<WanServerBookmark> CustomWanServers { get; set; } = new();
    public bool FullscreenByDefault { get; set; } = true;
    public int WindowWidth { get; set; } = 1280;
    public int WindowHeight { get; set; } = 720;
    public const float MinDirectControlMoveSpeedMps = 0f;
    public const float MaxDirectControlMoveSpeedMps = 6.0f;
    public const float StepDirectControlMoveSpeedMps = 0.5f;
    public const float DefaultDirectControlMoveSpeedMps = 3.0f;

    public const float MinDirectControlSpinRateRadS = 0f;
    public const float MaxDirectControlSpinRateRadS = 25.0f;
    public const float StepDirectControlSpinRateRadS = 0.5f;
    public const float DefaultDirectControlSpinRateRadS = 12.5f;

    public const float MinDirectControlMoveAccelMps2 = 1f;
    public const float MaxDirectControlMoveAccelMps2 = 50f;
    public const float StepDirectControlMoveAccelMps2 = 1f;
    public const float DefaultDirectControlMoveAccelMps2 = 24f;

    public static float NormalizeDirectControlMoveAccelMps2(float value) => float.IsFinite(value)
        ? Math.Clamp(value, MinDirectControlMoveAccelMps2, MaxDirectControlMoveAccelMps2)
        : DefaultDirectControlMoveAccelMps2;

    public const float MinDirectControlSpinAccelRadS2 = 5f;
    public const float MaxDirectControlSpinAccelRadS2 = 300f;
    public const float StepDirectControlSpinAccelRadS2 = 5f;
    public const float DefaultDirectControlSpinAccelRadS2 = 100f;

    public static float NormalizeDirectControlSpinAccelRadS2(float value) => float.IsFinite(value)
        ? Math.Clamp(value, MinDirectControlSpinAccelRadS2, MaxDirectControlSpinAccelRadS2)
        : DefaultDirectControlSpinAccelRadS2;

    public const float DefaultJumpHeightM = .4f;
    public static float NormalizeJumpHeightM(float value) => float.IsFinite(value)
        ? Math.Clamp(value, 0, 1) : DefaultJumpHeightM;

    public const float MinProjectileMuzzleSpeedMps = 10.0f;
    public const float MaxProjectileMuzzleSpeedMps = 35.0f;
    public const float StepProjectileMuzzleSpeedMps = 0.5f;
    public const float DefaultProjectileMuzzleSpeedMps = 24.0f;
    public const float MinDirectControlFireRateHz = 1.0f;
    public const float MaxDirectControlFireRateHz = 30.0f;
    public const float StepDirectControlFireRateHz = 1.0f;
    public const float DefaultDirectControlFireRateHz = 10.0f;

    public static float NormalizeDirectControlMoveSpeedMps(float value)
    {
        if (!float.IsFinite(value)) return DefaultDirectControlMoveSpeedMps;
        return Math.Clamp(value, MinDirectControlMoveSpeedMps, MaxDirectControlMoveSpeedMps);
    }

    public static float NormalizeDirectControlSpinRateRadS(float value)
    {
        if (!float.IsFinite(value)) return DefaultDirectControlSpinRateRadS;
        return Math.Clamp(value, MinDirectControlSpinRateRadS, MaxDirectControlSpinRateRadS);
    }

    public static float NormalizeProjectileSpeedRangeMps(float value) => float.IsFinite(value)
        ? Math.Clamp(value, 0, 5) : 0;

    public static float NormalizeProjectileMuzzleSpeedMps(float value)
    {
        if (!float.IsFinite(value)) return DefaultProjectileMuzzleSpeedMps;
        return Math.Clamp(value, MinProjectileMuzzleSpeedMps, MaxProjectileMuzzleSpeedMps);
    }

    public static float NormalizeDirectControlFireRateHz(float value)
    {
        if (!float.IsFinite(value)) return DefaultDirectControlFireRateHz;
        return Math.Clamp(value, MinDirectControlFireRateHz, MaxDirectControlFireRateHz);
    }

    public void ResetDriveSettings()
    {
        DirectControlMoveSpeedMps = DefaultDirectControlMoveSpeedMps;
        DirectControlSpinRateRadS = DefaultDirectControlSpinRateRadS;
        DirectControlMoveAccelMps2 = DefaultDirectControlMoveAccelMps2;
        DirectControlSpinAccelRadS2 = DefaultDirectControlSpinAccelRadS2;
        JumpHeightM = DefaultJumpHeightM;
        WheelFriction = DefaultWheelFriction;
        SuperCapEnabled = true;
        ChassisUnlimitedPower = false;
    }

    public void ResetWeaponSettings()
    {
        ProjectileMuzzleSpeedMps = DefaultProjectileMuzzleSpeedMps;
        DirectControlFireRateHz = DefaultDirectControlFireRateHz;
        ProjectileSpeedRangeMps = 1f;
        DispersionDistanceM = 10;
        AutoAimMode = AutoAimMode.Enemy;
        AutoAimFovDeg = DefaultAutoAimFovDeg;
        DirectControlHeatProtectionEnabled = true;
    }

    public float MouseSensitivity { get; set; } = 0.36f;
    public float DirectControlMoveSpeedMps { get; set; } = DefaultDirectControlMoveSpeedMps;
    public float DirectControlSpinRateRadS { get; set; } = DefaultDirectControlSpinRateRadS;
    public float DirectControlMoveAccelMps2 { get; set; } = DefaultDirectControlMoveAccelMps2;
    public float DirectControlSpinAccelRadS2 { get; set; } = DefaultDirectControlSpinAccelRadS2;
    public float JumpHeightM { get; set; } = DefaultJumpHeightM;
    public bool ChassisUnlimitedPower { get; set; }
    public bool SuperCapEnabled { get; set; } = true;
    public const double DefaultWheelFriction = .90;
    private double _wheelFriction = DefaultWheelFriction;
    public double WheelFriction
    {
        get => _wheelFriction;
        set => _wheelFriction = NormalizeWheelFriction(value);
    }
    public static double NormalizeWheelFriction(double value) =>
        double.IsFinite(value) ? Math.Clamp(value, .01, 3) : DefaultWheelFriction;

    // Keep the existing voltage key so saved supplies become open-circuit settings.
    public const double DefaultSupplyVoltage = 25.2;
    public const double DefaultBatteryResistanceMilliOhm = 40;
    private double _supplyVoltage = DefaultSupplyVoltage;
    private double _batteryResistanceMilliOhm = DefaultBatteryResistanceMilliOhm;
    public double SupplyVoltage
    {
        get => _supplyVoltage;
        set => _supplyVoltage = NormalizeSupplyVoltage(value);
    }
    public static double NormalizeSupplyVoltage(double value) =>
        double.IsFinite(value) ? Math.Clamp(value, 18, 26) : DefaultSupplyVoltage;
    public double BatteryResistanceMilliOhm
    {
        get => _batteryResistanceMilliOhm;
        set => _batteryResistanceMilliOhm = NormalizeBatteryResistanceMilliOhm(value);
    }
    public static double NormalizeBatteryResistanceMilliOhm(double value) =>
        double.IsFinite(value) ? Math.Clamp(value, 0, 100) : DefaultBatteryResistanceMilliOhm;

    public float ProjectileSpeedRangeMps { get; set; } = 1f;
    public int DispersionDistanceM { get; set; } = 10;
    public float ProjectileMuzzleSpeedMps { get; set; } = DefaultProjectileMuzzleSpeedMps;
    public LobbyRules? SoloRoomRules { get; set; }
    public LobbyRules? LanRoomRules { get; set; }
    public AutoAimMode AutoAimMode { get; set; } = AutoAimMode.Enemy;
    public const float DefaultAutoAimFovDeg = 45f;
    private float _autoAimFovDeg = DefaultAutoAimFovDeg;
    public float AutoAimFovDeg
    {
        get => _autoAimFovDeg;
        set => _autoAimFovDeg = NormalizeAutoAimFovDeg(value);
    }
    public static float NormalizeAutoAimFovDeg(float value) =>
        float.IsFinite(value) ? Math.Clamp(value, 10f, 120f) : DefaultAutoAimFovDeg;
    public float DirectControlFireRateHz { get; set; } = DefaultDirectControlFireRateHz;
    public bool DirectControlHeatProtectionEnabled { get; set; } = true;
    public float MasterVolume { get; set; } = 0.50f;
    public float BgmVolume { get; set; } = 0.50f;
    public bool Muted { get; set; }

    [JsonIgnore]
    public bool AudioEnabled
    {
        get => !Muted;
        set => Muted = !value;
    }

    // Official P-key student client panel preferences (persisted & bidirectionally synced)
    public bool ShowCrosshair { get; set; } = true;
    public bool ShowMinimap { get; set; } = true;
    public bool ShowCustomUi { get; set; } = true;
    public ChassisPriority ChassisType { get; set; } = ChassisPriority.Health;
    public WeaponPriority ShooterType { get; set; } = WeaponPriority.Cooling;
    public CameraDirection VideoDirection { get; set; } = CameraDirection.Forward;
    public DecodeMode VideoDecodeMode { get; set; } = DecodeMode.Auto;
    public TransmissionChannel VideoChannel { get; set; } = TransmissionChannel.None;
    public InputSource ControlInputSource { get; set; } = InputSource.Official;

    [JsonIgnore]
    public int ControlSensitivityInt
    {
        get => Math.Clamp((int)Math.Round(MouseSensitivity * 100f), 0, 100);
        set => MouseSensitivity = Math.Clamp(value, 0, 100) / 100f;
    }

    /// <summary>
    /// Persisted log level. First-run default is Info (never polluted by single-run CLI --log-level).
    /// </summary>
    public LogLevel LogLevel { get; set; } = LogLevel.Info;

    /// <summary>
    /// Whether unified total log size limit is enabled (default true, 100 MB).
    /// </summary>
    public bool LogSizeLimitEnabled { get; set; } = true;

    /// <summary>
    /// Unified total cap (MB) across ALL log files under logs/ when LogSizeLimitEnabled is true (default 100 MB).
    /// </summary>
    public int LogMaxTotalMb { get; set; } = 100;

    /// <summary>
    /// Whether time-based log retention pruning is enabled (default false = keep indefinitely by age).
    /// </summary>
    public bool LogRetentionLimitEnabled { get; set; } = false;

    /// <summary>
    /// Log retention window in days when LogRetentionLimitEnabled is true (default 7 days).
    /// </summary>
    public int LogRetentionDays { get; set; } = 7;

    [JsonIgnore]
    public int EffectiveLogMaxTotalMb => LogSizeLimitEnabled ? Math.Clamp(LogMaxTotalMb, 10, 65536) : 0;

    [JsonIgnore]
    public long EffectiveLogMaxTotalBytes => EffectiveLogMaxTotalMb <= 0 ? 0L : EffectiveLogMaxTotalMb * 1024L * 1024L;

    [JsonIgnore]
    public int EffectiveLogRetentionDays => LogRetentionLimitEnabled ? Math.Clamp(LogRetentionDays, 1, 3650) : 0;

    public Dictionary<string, Dictionary<InputAction, string>> RobotKeyBindings { get; set; } = [];

    // A player can intentionally rebind Z/C back to the former defaults.
    // Migrate only files written before the switch to firmware key order.
    [JsonInclude]
    public bool WheelLegKeysMigrated { get; private set; }

    // Legacy settings used a single profile. Import it only when the package has no profile.
    [JsonPropertyName("KeyBindings"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public Dictionary<InputAction, string>? LegacyBindings { get; set; }

    public Dictionary<InputAction, string> BindingsFor(string? profileId)
    {
        if (string.IsNullOrWhiteSpace(profileId)) profileId = RobotVehicleCatalog.DefaultPackageId;
        if (!RobotKeyBindings.TryGetValue(profileId, out var bindings))
            RobotKeyBindings[profileId] = bindings = new KeyBindingProfile(profileId: profileId).ExportDictionary();
        return bindings;
    }

    [JsonIgnore]
    public float EffectiveSfxGain => Muted ? 0f : Math.Clamp(MasterVolume, 0f, 1f);

    [JsonIgnore]
    public float EffectiveBgmGain => Muted ? 0f : Math.Clamp(BgmVolume, 0f, 1f);

    /// <summary>
    /// Resets ONLY the official P-key player settings panel items without touching system graphics/RT/keybinds/logs!
    /// </summary>
    public void ResetPlayerPanelDefaults()
    {
        ChassisType = ChassisPriority.Health;
        ShooterType = WeaponPriority.Cooling;
        VideoDirection = CameraDirection.Forward;
        VideoDecodeMode = DecodeMode.Auto;
        VideoChannel = TransmissionChannel.None;
        MouseSensitivity = OfficialMouseSensitivity.DefaultNormalized;
        MasterVolume = 0.50f;
        BgmVolume = 0.50f;
        Render.VSync = false;
        Render.TargetFps = 60;
        ShowCustomUi = true;
        ShowCrosshair = true;
        ShowMinimap = true;
        ControlInputSource = InputSource.Official;
    }

    [JsonIgnore]
    public string EffectivePlayerRemark =>
        string.IsNullOrWhiteSpace(PlayerRemark)
            ? (string.IsNullOrWhiteSpace(Environment.UserName) ? L.Get("appSettings.Player") : Environment.UserName.Trim())
            : PlayerRemark.Trim();

    [JsonIgnore]
    public string EffectiveRoomName =>
        string.IsNullOrWhiteSpace(CustomRoomName)
            ? (string.IsNullOrWhiteSpace(Environment.MachineName) ? "SimMaster" : Environment.MachineName.Trim())
            : CustomRoomName.Trim();

    public void SetPlayerRemarkIfCustomized(string? value)
    {
        var trimmed = (value ?? string.Empty).Trim();
        var sysDefault = string.IsNullOrWhiteSpace(Environment.UserName) ? L.Get("appSettings.Player") : Environment.UserName.Trim();
        if (string.IsNullOrEmpty(trimmed) || (string.IsNullOrEmpty(PlayerRemark) && string.Equals(trimmed, sysDefault, StringComparison.Ordinal)))
            PlayerRemark = string.Empty;
        else
            PlayerRemark = trimmed;
    }

    public void SetRoomNameIfCustomized(string? value)
    {
        var trimmed = (value ?? string.Empty).Trim();
        var sysDefault = string.IsNullOrWhiteSpace(Environment.MachineName) ? "SimMaster" : Environment.MachineName.Trim();
        if (string.IsNullOrEmpty(trimmed) || (string.IsNullOrEmpty(CustomRoomName) && string.Equals(trimmed, sysDefault, StringComparison.Ordinal)))
            CustomRoomName = string.Empty;
        else
            CustomRoomName = trimmed;
    }

    /// <summary>
    /// Loads existing settings.json, or creates a fresh default settings.json on first launch.
    /// Per Render-3.1 contract, SimMaster is the ONLY process that creates/writes settings.json.
    /// </summary>
    public static AppSettings LoadOrCreateDefault(string path, bool createIfMissing = true)
    {
        var existed = File.Exists(path);
        var settings = LoadOrDefault(path);
        if (!existed && createIfMissing)
        {
            settings.Save(path);
        }
        return settings;
    }

    public static AppSettings LoadOrDefault(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                var json = File.ReadAllText(path);
                var loaded = JsonSerializer.Deserialize<AppSettings>(json, JsonOptions);
                if (loaded is not null)
                {
                    loaded.Render ??= new RenderSettings();
                    loaded.Render.Normalize();
                    loaded.Sensors ??= new SensorSettings();
                    loaded.Sensors.Normalize();
                    if (!ArenaMapMetadata.IsSelectable(loaded.MenuBackgroundMap))
                        loaded.MenuBackgroundMap = ArenaMapId.Arena7v7;
                    loaded.MouseSensitivity = Math.Clamp(loaded.MouseSensitivity, 0.0f, 1.0f);
                    RobotParameters.From(loaded).ApplyTo(loaded);
                    loaded.MasterVolume = Math.Clamp(loaded.MasterVolume, 0f, 1f);
                    loaded.BgmVolume = Math.Clamp(loaded.BgmVolume, 0f, 1f);
                    loaded.WindowWidth = Math.Clamp(loaded.WindowWidth, 960, 7680);
                    loaded.WindowHeight = Math.Clamp(loaded.WindowHeight, 600, 4320);
                    loaded.LogMaxTotalMb = Math.Clamp(loaded.LogMaxTotalMb, 10, 65536);
                    loaded.LogRetentionDays = Math.Clamp(loaded.LogRetentionDays <= 0 ? 7 : loaded.LogRetentionDays, 1, 3650);
                    loaded.CustomWanServers ??= [];
                    loaded.RobotKeyBindings ??= [];
                    if (loaded.LegacyBindings is { } legacy)
                        loaded.RobotKeyBindings.TryAdd(RobotVehicleCatalog.DefaultPackageId, legacy);
                    loaded.LegacyBindings = null;
                    if (!loaded.WheelLegKeysMigrated &&
                        loaded.RobotKeyBindings.GetValueOrDefault(RobotVehicleCatalog.DefaultPackageId) is { } wheel &&
                        wheel.GetValueOrDefault(InputAction.RobotLegHigh) == "Z" &&
                        wheel.GetValueOrDefault(InputAction.RobotLegLow) == "C" &&
                        wheel.GetValueOrDefault(InputAction.RobotLegMiddle) is null or "X")
                    {
                        wheel.Remove(InputAction.RobotLegHigh);
                        wheel.Remove(InputAction.RobotLegLow);
                    }
                    foreach (var (id, profile) in loaded.RobotKeyBindings)
                        loaded.RobotKeyBindings[id] = new KeyBindingProfile(profile, id).ExportDictionary();
                    return loaded;
                }
            }
        }
        catch
        {
            // Fall back cleanly to defaults if settings file is corrupted or inaccessible.
        }

        var defaults = new AppSettings();
        defaults.Render.Normalize();
        defaults.Sensors.Normalize();
        return defaults;
    }

    private Task _pendingSave = Task.CompletedTask;

    public void Save(string path) => SaveAsync(path).GetAwaiter().GetResult();

    public Task SaveAsync(string path)
    {
        // Snapshot mutable UI state on its owner thread. Serialize writes in request order.
        try
        {
            Render ??= new RenderSettings();
            Render.Normalize();
            Sensors ??= new SensorSettings();
            Sensors.Normalize();
            RobotParameters.From(this).ApplyTo(this);
            WheelLegKeysMigrated = true;
            var json = JsonSerializer.Serialize(this, JsonOptions);
            return _pendingSave = _pendingSave.ContinueWith(_ => WriteSnapshot(path, json), TaskScheduler.Default);
        }
        catch (JsonException) { return _pendingSave; }
    }

    private static void WriteSnapshot(string path, string json)
    {
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            var dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            File.WriteAllText(temp, json);
            File.Move(temp, path, overwrite: true);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            try { File.Delete(temp); }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
        }
    }
}
