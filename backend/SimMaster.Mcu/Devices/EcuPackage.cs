using System.Text.Json;
using System.Text.Json.Serialization;
using SimMaster.Core;

namespace SimMaster.Mcu;

public sealed record MotorSpec(string Protocol, double MaxTorqueNm, double MaxCurrentA, double ResistanceOhm,
    double AngleRange = Math.PI, double SpeedRange = 0, double TorqueRange = 0, int RawCurrent = 0,
    double Inertia = .002, double Viscosity = .008, VoltageControl? Voltage = null);
public sealed record VoltageControl(uint[] CommandIds, double FullScale, double BackEmfPerRadS);
public sealed record CapacitorSpec(uint CommandId, uint FeedbackId, double CapacitanceF, double ResistanceOhm,
    double FullVoltageV, double MaxCurrentA, double Efficiency, CapacitorProtocol Protocol);
public sealed record MotorBinding(string Name, string Joint, string BoardId, string CanBus, string MotorType,
    uint CommandId, uint FeedbackId, string PowerPort, bool InvertDir = false, double ZeroOffsetRad = 0,
    double Reduction = 1, double? MaxTorqueNm = null, double? MaxCurrentA = null,
    int FeedbackPeriodUs = 1000, int FeedbackPhaseUs = 0, string? Transmission = null, string? TransmissionInput = null);
public sealed record FiveBarBinding(string Name, string Hip, string Knee, int Mirror, double[] Thigh, double[] Calf,
    double ActiveLinkM, double PassiveLinkM);
public sealed record LauncherBinding(string Left, string Right, string Feeder, double WheelRadiusM, double ShotsPerRev);
public sealed record CapacitorBinding(string Model, string BoardId, string CanBus);
public sealed record RefereeBinding(string Type, string BoardId, string Peripheral, uint RxId = 0, uint TxId = 1);
public sealed record SensorMount(float[] RpyDeg);
public sealed record ImuCalibration(float[] GyroBiasRadS, float GravityMps2);
[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record PeripheralOverride([property: JsonRequired] bool Enabled);
public sealed record BoardBinding(string BoardId, string Type, string FirmwarePath, string MountLink,
    SensorMount LocalPose, ImuCalibration Imu, Dictionary<string, string> SerialBindings,
    string? Profile = null, int? Mips = null, Dictionary<string, PeripheralOverride>? Peripherals = null,
    string[]? HighFreqTimerWhitelist = null);

public sealed record EcuManifest(int SchemaVersion, BoardBinding[] Boards, string[][] CanLinks, MotorBinding[] Actuators,
    RefereeBinding Referee, CapacitorBinding? SuperCap, LauncherBinding? Launcher, FiveBarBinding[]? Transmissions);

public sealed class EcuPackage
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    public EcuManifest Manifest { get; }
    public RenodeBoard[] Boards { get; }
    public IReadOnlyList<(string BoardId, string Peripheral)> CdcPorts { get; }
    public IReadOnlyDictionary<string, MotorSpec> Motors { get; }
    public IReadOnlyDictionary<string, CapacitorSpec> SuperCaps { get; }

    public EcuPackage(string directory)
    {
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        Manifest = JsonSerializer.Deserialize<EcuManifest>(File.ReadAllBytes(RobotPackageValidator.ResolveFile(root, "ecu.json")), Json)
            ?? throw new InvalidDataException("Missing ECU manifest.");
        if (Manifest is not { SchemaVersion: 2, Boards.Length: > 0 and <= 32, Actuators: not null, CanLinks: not null, Referee: not null })
            throw new InvalidDataException("Unsupported ECU manifest.");
        Motors = LoadLibrary<MotorSpec>(root, "motors.json");
        SuperCaps = LoadLibrary<CapacitorSpec>(root, "supercaps.json");
        Boards = Manifest.Boards.Select(b =>
        {
            if (b is null || !RobotPackageValidator.IsIdentifier(b.BoardId) || string.IsNullOrWhiteSpace(b.Type) ||
                b.Mips is <= 0 || b.SerialBindings is null || b.LocalPose?.RpyDeg is not { Length: 3 } ||
                b.Imu?.GyroBiasRadS is not { Length: 3 })
                throw new InvalidDataException($"Invalid ECU board '{b?.BoardId}'.");
            var profile = BoardProfile.Resolve(b.Profile ?? b.Type);
            var elf = RobotPackageValidator.ResolveFile(root, b.FirmwarePath);
            var endpoints = new List<byte>();
            foreach (string name in b.SerialBindings.Keys.Where(k => k.StartsWith("CDC", StringComparison.Ordinal)))
            {
                if (!byte.TryParse(name.AsSpan(3), out var endpoint) || endpoint == 0 ||
                    endpoint > profile.CdcCount || name != $"CDC{endpoint}")
                    throw new InvalidDataException($"Invalid USB channel {b.BoardId}.{name}.");
                endpoints.Add(endpoint);
            }
            return new RenodeBoard(b.BoardId, profile, elf, b.Mips) { CdcEndpoints = endpoints, Ecu = Manifest };
        }).ToArray();
        CdcPorts = Boards.SelectMany(b => b.CdcEndpoints.Select(ep => (b.BoardId, $"CDC{ep}"))).ToArray();
        var ids = Boards.Select(board => board.BoardId).ToHashSet(StringComparer.Ordinal);
        var buses = Boards.SelectMany(board => board.Profile.CanPorts.Select(bus => (board.BoardId, bus))).ToHashSet();
        if (ids.Count != Boards.Length || !ids.Contains(Manifest.Referee.BoardId))
            throw new InvalidDataException("Duplicate board ID or missing referee board.");
        var names = new HashSet<string>();
        foreach (var m in Manifest.Actuators)
            if (m is null || !names.Add(m.Name) || !buses.Contains((m.BoardId, m.CanBus)) ||
                string.IsNullOrWhiteSpace(m.MotorType) || !Motors.ContainsKey(m.MotorType) ||
                m.FeedbackPeriodUs < 1 || m.FeedbackPhaseUs < 0 || m.Reduction <= 0 ||
                m.PowerPort is not ("chassis" or "gimbal" or "shooter"))
                throw new InvalidDataException($"Invalid actuator {m?.Name}.");
        if (Manifest.Launcher is { } l && (!names.Contains(l.Left) || !names.Contains(l.Right) ||
            !names.Contains(l.Feeder) || l.ShotsPerRev <= 0 || l.WheelRadiusM <= 0))
            throw new InvalidDataException("Invalid launcher binding.");
        if (Manifest.SuperCap is { } cap)
        {
            if (string.IsNullOrWhiteSpace(cap.Model) || !SuperCaps.TryGetValue(cap.Model, out var spec) ||
                !buses.Contains((cap.BoardId, cap.CanBus))) throw new InvalidDataException("Invalid capacitor binding.");
            CapacitorProtocol.Validate(spec);
        }
    }

    private static Dictionary<string, T> LoadLibrary<T>(string root, string file)
    {
        using var source = typeof(EcuPackage).Assembly.GetManifestResourceStream($"SimMaster.Mcu.Devices.{file}")!;
        var library = JsonSerializer.Deserialize<Dictionary<string, T>>(source, Json)!;
        var path = Path.Combine(root, file);
        if (!File.Exists(path)) return library;
        using var overrides = JsonDocument.Parse(File.ReadAllBytes(RobotPackageValidator.ResolveFile(root, file)));
        foreach (var model in overrides.RootElement.EnumerateObject())
        {
            var values = library.TryGetValue(model.Name, out var current)
                ? JsonSerializer.SerializeToElement(current, Json).Deserialize<Dictionary<string, JsonElement>>()!
                : new Dictionary<string, JsonElement>();
            foreach (var prop in model.Value.EnumerateObject()) values[prop.Name] = prop.Value;
            library[model.Name] = JsonSerializer.SerializeToElement(values).Deserialize<T>(Json)!;
        }
        return library;
    }
}
