using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text.RegularExpressions;

namespace SimMaster.Core;

/// <summary>Firmware-reported USB device descriptor from STM32 EP0 GET_DESCRIPTOR.</summary>
public sealed record FirmwareUsbDescriptor(
    ushort VendorId,
    ushort ProductId,
    string Manufacturer,
    string Product,
    string SerialNumber)
{
    public bool IsValid => VendorId != 0 && ProductId != 0;
    public string VidPid => IsValid ? SensorSettings.FormatVidPid(VendorId, ProductId) : string.Empty;
}

/// <summary>Persisted algorithm peripheral configuration, identity overrides and MID-360 parameters.</summary>
public sealed partial class SensorSettings
{
    public const string DefaultHikVendor = "Hikrobot";
    public const string DefaultHikModel = "MV-CS016-10UC";
    public const string DefaultHikSerial = "DA0000001";
    public const string DefaultHikUserId = "";
    public const ushort HikVendorId = 0x2bdf;
    public const ushort HikProductId = 0x0001;
    public const string HikVidPid = "2bdf:0001";

    public const string DefaultUvcVendor = "Generic";
    public const string DefaultUvcProduct = "USB Camera";
    public const string DefaultUvcVidPid = "0c45:6366";
    public const string DefaultUvcSerial = "200901010001";
    private const string LegacyUvcProduct = "Industrial Camera";
    private const string LegacyUvcVidPid = "1209:534e";
    private const string LegacyUvcSerial = "SIM-UVC-01";

    public const string Stm32VidPid = "0483:5740";
    public const string Stm32Vendor = "STMicroelectronics";
    public const string DefaultSerialProduct = "STM32 Virtual ComPort";
    public const string DefaultSerialSerial = "00000000001A";

    public const int MinLidarPortOffset = -10000;
    public const int MaxLidarPortOffset = 8000;
    public const float MaxLidarNoiseMm = 50f;

    // Persisted peripheral enable switches (all OFF by default for new users; auto-mounted when available if enabled).
    public bool SerialEnabled { get; set; } = false;
    public bool CameraEnabled { get; set; } = false;
    public bool LidarEnabled { get; set; } = false;

    public string WslDistro { get; set; } = string.Empty;
    public string CameraProtocol { get; set; } = "Uvc";
    public int CameraWidth { get; set; } = 1440;
    public int CameraHeight { get; set; } = 1080;
    public int CameraFps { get; set; } = 120;
    public double CameraExposureUs { get; set; } = 2000;
    public double CameraGainDb { get; set; } = 0;

    // Hikvision USB3 Vision (VID:PID fixed to 2bdf:0001)
    public string HikModel { get; set; } = DefaultHikModel;
    public string HikSerial { get; set; } = DefaultHikSerial;
    public string HikDeviceUserId { get; set; } = DefaultHikUserId;

    // Standard UVC camera
    public string UvcProduct { get; set; } = DefaultUvcProduct;
    public string UvcVidPid { get; set; } = DefaultUvcVidPid;
    public string UvcSerial { get; set; } = DefaultUvcSerial;
    public string UvcSymlink { get; set; } = string.Empty;

    // USB CDC-ACM virtual serial: blank fields follow firmware EP0 descriptor (or STM32 fallback)
    private string? legacySerialPreset;
    [System.Text.Json.Serialization.JsonPropertyName("SerialPreset")]
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? LegacySerialPreset
    {
        get => null;
        set => legacySerialPreset = value;
    }

    public string SerialVidPid { get; set; } = string.Empty;
    public string SerialProduct { get; set; } = string.Empty;
    public string SerialSerial { get; set; } = string.Empty;
    public string SerialSymlink { get; set; } = string.Empty;

    // MID-360 Lidar
    public string LidarTarget { get; set; } = string.Empty;
    public int LidarPortOffset { get; set; } = 0;
    public float LidarNoiseMm { get; set; } = 0f;

    [GeneratedRegex("^[A-Za-z0-9._-]+$", RegexOptions.CultureInvariant)]
    private static partial Regex SafeDeviceNameRegex();

    public void Normalize()
    {
        WslDistro = (WslDistro ?? string.Empty).Trim();
        CameraProtocol = string.Equals(CameraProtocol, "Usb3Vision", StringComparison.OrdinalIgnoreCase)
            ? "Usb3Vision"
            : "Uvc";
        CameraWidth = Math.Clamp(CameraWidth & ~1, 64, 1440);
        CameraHeight = Math.Clamp(CameraHeight & ~1, 64, 1080);
        CameraFps = Math.Clamp(CameraFps, 10, 240);
        CameraExposureUs = double.IsFinite(CameraExposureUs) ? Math.Clamp(CameraExposureUs, 10, 1_000_000) : 2000;
        CameraGainDb = double.IsFinite(CameraGainDb) ? Math.Clamp(CameraGainDb, 0, 48) : 0;

        HikModel = SanitizeAscii(HikModel, DefaultHikModel, 63);
        HikSerial = SanitizeAscii(HikSerial, DefaultHikSerial, 63);
        HikDeviceUserId = SanitizeOptionalAscii(HikDeviceUserId, 63);

        UvcProduct = SanitizeAscii(UvcProduct, DefaultUvcProduct, 63);
        if (string.Equals(UvcProduct, LegacyUvcProduct, StringComparison.Ordinal))
            UvcProduct = DefaultUvcProduct;
        UvcVidPid = TryParseVidPid(UvcVidPid, out var uvcVid, out var uvcPid)
            ? FormatVidPid(uvcVid, uvcPid)
            : DefaultUvcVidPid;
        if (string.Equals(UvcVidPid, LegacyUvcVidPid, StringComparison.OrdinalIgnoreCase))
            UvcVidPid = DefaultUvcVidPid;
        UvcSerial = SanitizeAscii(UvcSerial, DefaultUvcSerial, 63);
        if (string.Equals(UvcSerial, LegacyUvcSerial, StringComparison.Ordinal))
            UvcSerial = DefaultUvcSerial;
        UvcSymlink = TryNormalizeLinuxSymlink(UvcSymlink, out var uvcLink) ? uvcLink : string.Empty;

        // Migrate legacy SerialPreset auto-populated defaults back to blank (follow firmware).
        if (!string.IsNullOrWhiteSpace(legacySerialPreset))
        {
            if (string.Equals(legacySerialPreset, "stm32", StringComparison.OrdinalIgnoreCase) &&
                string.Equals(SerialVidPid, Stm32VidPid, StringComparison.OrdinalIgnoreCase) &&
                string.Equals(SerialProduct, DefaultSerialProduct, StringComparison.Ordinal) &&
                string.Equals(SerialSerial, "SIM-CDC-01", StringComparison.Ordinal))
            {
                SerialVidPid = string.Empty;
                SerialProduct = string.Empty;
                SerialSerial = string.Empty;
            }
            legacySerialPreset = null;
        }
        if (string.IsNullOrWhiteSpace(SerialVidPid))
            SerialVidPid = string.Empty;
        else if (TryParseVidPid(SerialVidPid, out var serVid, out var serPid))
            SerialVidPid = FormatVidPid(serVid, serPid);
        else
            SerialVidPid = string.Empty;

        SerialProduct = SanitizeOptionalAscii(SerialProduct, 63);
        SerialSerial = SanitizeOptionalAscii(SerialSerial, 63);
        SerialSymlink = TryNormalizeLinuxSymlink(SerialSymlink, out var serLink) ? serLink : string.Empty;

        LidarTarget = TryNormalizeIpv4(LidarTarget, out var ip) ? ip : string.Empty;
        LidarPortOffset = Math.Clamp(LidarPortOffset, MinLidarPortOffset, MaxLidarPortOffset);
        LidarNoiseMm = float.IsFinite(LidarNoiseMm) ? Math.Clamp(LidarNoiseMm, 0f, MaxLidarNoiseMm) : 0f;
    }

    public IndustrialCameraSettings ToCameraSettings()
    {
        Normalize();
        return new IndustrialCameraSettings(CameraWidth, CameraHeight, CameraFps, CameraExposureUs, CameraGainDb);
    }

    public void UpdateCameraSettings(IndustrialCameraSettings settings)
    {
        CameraWidth = settings.Width;
        CameraHeight = settings.Height;
        CameraFps = settings.Fps;
        CameraExposureUs = settings.ExposureUs;
        CameraGainDb = settings.GainDb;
        Normalize();
    }

    public (ushort Vid, ushort Pid, string Vendor, string Product, string Serial) ResolveSerialIdentity(
        FirmwareUsbDescriptor? firmware = null)
    {
        Normalize();
        var fwValid = firmware is { IsValid: true };
        ushort vid, pid;
        string vendor;
        if (TryParseVidPid(SerialVidPid, out vid, out pid))
        {
            vendor = string.Equals(SerialVidPid, Stm32VidPid, StringComparison.OrdinalIgnoreCase)
                ? Stm32Vendor
                : (fwValid && vid == firmware!.VendorId && !string.IsNullOrWhiteSpace(firmware.Manufacturer)
                    ? firmware.Manufacturer
                    : DefaultUvcVendor);
        }
        else if (fwValid)
        {
            vid = firmware!.VendorId;
            pid = firmware.ProductId;
            vendor = SanitizeAscii(firmware.Manufacturer, Stm32Vendor, 63);
        }
        else
        {
            TryParseVidPid(Stm32VidPid, out vid, out pid);
            vendor = Stm32Vendor;
        }

        string product = !string.IsNullOrEmpty(SerialProduct)
            ? SerialProduct
            : (fwValid && !string.IsNullOrWhiteSpace(firmware!.Product)
                ? SanitizeAscii(firmware.Product, DefaultSerialProduct, 63)
                : DefaultSerialProduct);

        string serial = !string.IsNullOrEmpty(SerialSerial)
            ? SerialSerial
            : (fwValid && !string.IsNullOrWhiteSpace(firmware!.SerialNumber)
                ? SanitizeAscii(firmware.SerialNumber, DefaultSerialSerial, 63)
                : DefaultSerialSerial);

        return (vid, pid, vendor, product, serial);
    }

    public static bool TryParseVidPid(string? value, out ushort vid, out ushort pid)
    {
        vid = pid = 0;
        if (string.IsNullOrWhiteSpace(value)) return false;
        var parts = value.Trim().Split(':');
        if (parts.Length != 2 || parts[0].Length is < 1 or > 4 || parts[1].Length is < 1 or > 4)
            return false;
        if (!ushort.TryParse(parts[0], NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out vid) ||
            !ushort.TryParse(parts[1], NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out pid))
            return false;
        return vid != 0 && pid != 0;
    }

    public static string FormatVidPid(ushort vid, ushort pid) => $"{vid:x4}:{pid:x4}";

    public static bool TryNormalizeLinuxSymlink(string? value, out string normalized)
    {
        normalized = string.Empty;
        if (string.IsNullOrWhiteSpace(value)) return true;
        var trimmed = value.Trim();
        var name = trimmed.StartsWith("/dev/", StringComparison.Ordinal) ? trimmed[5..] : trimmed;
        if (name.Length is 0 or > 64 || name is "." or ".." || name.Contains("..", StringComparison.Ordinal) ||
            !SafeDeviceNameRegex().IsMatch(name))
            return false;
        normalized = "/dev/" + name;
        return true;
    }

    public static bool TryNormalizeIpv4(string? value, out string normalized)
    {
        normalized = string.Empty;
        if (string.IsNullOrWhiteSpace(value)) return true;
        if (!IPAddress.TryParse(value.Trim(), out var ip) ||
            ip.AddressFamily != AddressFamily.InterNetwork ||
            ip.Equals(IPAddress.Any) ||
            ip.Equals(IPAddress.Broadcast))
            return false;
        normalized = ip.ToString();
        return true;
    }

    public static string SanitizeAscii(string? value, string fallback, int maxLength)
    {
        var cleaned = SanitizeOptionalAscii(value, maxLength);
        return string.IsNullOrEmpty(cleaned) ? fallback : cleaned;
    }

    public static string SanitizeOptionalAscii(string? value, int maxLength)
    {
        if (string.IsNullOrWhiteSpace(value)) return string.Empty;
        var chars = value.Trim().Where(c => c is >= ' ' and <= '~').Take(maxLength).ToArray();
        return new string(chars).Trim();
    }
}
