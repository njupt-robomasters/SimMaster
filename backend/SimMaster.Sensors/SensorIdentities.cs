using SimMaster.Core;

namespace SimMaster.Sensors;

/// <summary>Hikvision USB3 Vision identity (VID:PID fixed to 2bdf:0001).</summary>
public sealed record U3vIdentity(
    string Model = SensorSettings.DefaultHikModel,
    string Serial = SensorSettings.DefaultHikSerial,
    string DeviceUserId = SensorSettings.DefaultHikUserId)
{
    public const string Vendor = SensorSettings.DefaultHikVendor;
    public const ushort VendorId = SensorSettings.HikVendorId;
    public const ushort ProductId = SensorSettings.HikProductId;
    public static string VidPidText { get; } = SensorSettings.FormatVidPid(VendorId, ProductId);

    public static U3vIdentity Default { get; } = new();

    public U3vIdentity Normalize() => new(
        SensorSettings.SanitizeAscii(Model, SensorSettings.DefaultHikModel, 63),
        SensorSettings.SanitizeAscii(Serial, SensorSettings.DefaultHikSerial, 63),
        SensorSettings.SanitizeOptionalAscii(DeviceUserId, 63));

    public static U3vIdentity FromSettings(SensorSettings settings)
    {
        settings.Normalize();
        return new U3vIdentity(settings.HikModel, settings.HikSerial, settings.HikDeviceUserId).Normalize();
    }
}

/// <summary>Standard UVC camera USB identity.</summary>
public sealed record UvcIdentity(
    ushort VendorId = 0x0c45,
    ushort ProductId = 0x6366,
    string Vendor = SensorSettings.DefaultUvcVendor,
    string Product = SensorSettings.DefaultUvcProduct,
    string Serial = SensorSettings.DefaultUvcSerial)
{
    public static UvcIdentity Default { get; } = new();

    public UvcIdentity Normalize() => new(
        VendorId == 0 ? (ushort)0x0c45 : VendorId,
        ProductId == 0 ? (ushort)0x6366 : ProductId,
        SensorSettings.SanitizeAscii(Vendor, SensorSettings.DefaultUvcVendor, 63),
        SensorSettings.SanitizeAscii(Product, SensorSettings.DefaultUvcProduct, 63),
        SensorSettings.SanitizeAscii(Serial, SensorSettings.DefaultUvcSerial, 63));

    public static UvcIdentity FromSettings(SensorSettings settings)
    {
        settings.Normalize();
        SensorSettings.TryParseVidPid(settings.UvcVidPid, out var vid, out var pid);
        return new UvcIdentity(vid, pid, SensorSettings.DefaultUvcVendor, settings.UvcProduct, settings.UvcSerial).Normalize();
    }
}

/// <summary>USB CDC-ACM virtual serial identity.</summary>
public sealed record SerialIdentity(
    ushort VendorId = 0x0483,
    ushort ProductId = 0x5740,
    string Vendor = SensorSettings.Stm32Vendor,
    string Product = SensorSettings.DefaultSerialProduct,
    string Serial = SensorSettings.DefaultSerialSerial)
{
    public static SerialIdentity Default { get; } = new();

    public SerialIdentity Normalize() => new(
        VendorId == 0 ? (ushort)0x0483 : VendorId,
        ProductId == 0 ? (ushort)0x5740 : ProductId,
        SensorSettings.SanitizeAscii(Vendor, SensorSettings.Stm32Vendor, 63),
        SensorSettings.SanitizeAscii(Product, SensorSettings.DefaultSerialProduct, 63),
        SensorSettings.SanitizeAscii(Serial, SensorSettings.DefaultSerialSerial, 63));

    public static SerialIdentity FromSettings(SensorSettings settings, FirmwareUsbDescriptor? firmware = null)
    {
        var (vid, pid, vendor, product, serial) = settings.ResolveSerialIdentity(firmware);
        return new SerialIdentity(vid, pid, vendor, product, serial).Normalize();
    }
}
