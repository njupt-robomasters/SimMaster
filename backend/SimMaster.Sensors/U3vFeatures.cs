using System.Collections.Concurrent;
using System.IO.Compression;
using System.Xml.Linq;
using SimMaster.Core;

namespace SimMaster.Sensors;

/// <summary>GenApi 1.1 feature graph. Numeric addresses are shared with GenCP.</summary>
internal static class U3vFeatures
{
    internal const int Width = 0x4000, Height = 0x4004, PixelFormat = 0x4008;
    internal const int FrameRate = 0x400c, RateEnable = 0x4010, Exposure = 0x4014, Gain = 0x4018;
    internal const int ExposureAuto = 0x401c, GainAuto = 0x4020, Acquisition = 0x4024;
    internal const int PayloadSize = 0x4028, RateMeasured = 0x402c, BalanceWhiteAuto = 0x4030;
    internal const string Model = SensorSettings.DefaultHikModel;
    internal const string Vendor = SensorSettings.DefaultHikVendor;
    internal const string Serial = SensorSettings.DefaultHikSerial;
    internal const int Mono8 = 0x01080001, BayerRG8 = 0x01080009, Rgb8 = 0x02180014, Bgr8 = 0x02180015;
    internal static readonly Dictionary<int, CameraFormat> Formats = new()
    {
        [BayerRG8] = CameraFormat.BayerRG8, [Mono8] = CameraFormat.Mono8,
        [Rgb8] = CameraFormat.Rgb8, [Bgr8] = CameraFormat.Bgr8
    };
    private static readonly XNamespace Ns = "http://www.genicam.org/GenApi/Version_1_1";
    private static readonly ConcurrentDictionary<string, byte[]> ArchiveCache = new(StringComparer.Ordinal);
    internal static readonly byte[] Archive = GetArchive(Model);

    internal static byte[] GetArchive(string? model)
    {
        var key = SensorSettings.SanitizeAscii(model, Model, 63);
        return ArchiveCache.GetOrAdd(key, BuildArchive);
    }

    private static string SafeEntryName(string model)
    {
        var chars = model.Select(c => char.IsLetterOrDigit(c) || c is '_' or '-' or '.' ? c : '_').ToArray();
        var name = new string(chars).Trim('.');
        return string.IsNullOrEmpty(name) ? Model : name;
    }

    private static byte[] BuildArchive(string model)
    {
        var root = new XElement(Ns + "RegisterDescription",
            new XAttribute("ModelName", model), new XAttribute("VendorName", Vendor),
            new XAttribute("StandardNameSpace", "USB"), new XAttribute("SchemaMajorVersion", 1),
            new XAttribute("SchemaMinorVersion", 1), new XAttribute("SchemaSubMinorVersion", 0),
            new XAttribute("MajorVersion", 1), new XAttribute("MinorVersion", 0), new XAttribute("SubMinorVersion", 0),
            new XAttribute("ProductGuid", "88E51EAD-9B07-461F-9D22-025E3C2A43FA"),
            new XAttribute("VersionGuid", "755AB6AE-F52B-416C-850B-60BE426C9F72"));
        var groups = new List<XElement>();
        XElement Category(string name, params XElement[] features)
        {
            var category = Node("Category", name, features.Select(f => Value("pFeature", f.Attribute("Name")!.Value)));
            groups.Add(category);
            root.Add(features);
            return category;
        }
        XElement Register(string name, int address, string kind = "IntReg", string access = "RW", int length = 4)
        {
            var node = Node(kind, name, Value("Address", $"0x{address:x}"), Value("Length", length),
                Value("AccessMode", access), Value("pPort", "Device"), Value("Cachable", "NoCache"));
            if (kind == "IntReg") node.Add(Value("Sign", "Unsigned"));
            if (kind != "StringReg") node.Add(Value("Endianess", "LittleEndian"));
            return node;
        }
        XElement Reference(string name, int address, string kind = "IntReg", string access = "RW")
        {
            var register = Register(name + "Reg", address, kind, access);
            register.SetAttributeValue("NameSpace", "Custom");
            root.Add(register);
            return Value("pValue", name + "Reg");
        }
        XElement Dimension(string name, int address, int max) => Node("Integer", name, Reference(name, address),
            Value("Min", 64), Value("Max", max), Value("Inc", 2));
        XElement Number(string name, int address, int min, int max, string unit) => Node("Float", name,
            Reference(name, address, "FloatReg"), Value("Min", min), Value("Max", max), Value("Unit", unit));
        XElement Auto(string name, int address) => Node("Enumeration", name,
            Entry("Off", 0), Entry("Once", 1), Entry("Continuous", 2), Reference(name, address));

        Category("DeviceControl",
            Register("DeviceVendorName", 4, "StringReg", "RO", 64),
            Register("DeviceModelName", 0x44, "StringReg", "RO", 64),
            Register("DeviceVersion", 0xc4, "StringReg", "RO", 64),
            Register("DeviceSerialNumber", 0x144, "StringReg", "RO", 64),
            Register("DeviceUserID", 0x184, "StringReg", "RW", 64));
        Category("ImageFormatControl", Dimension("Width", Width, 1440), Dimension("Height", Height, 1080),
            Node("Integer", "WidthMax", Value("Value", 1440)), Node("Integer", "HeightMax", Value("Value", 1080)),
            Node("Integer", "OffsetX", Value("Value", 0), Value("Min", 0), Value("Max", 0)),
            Node("Integer", "OffsetY", Value("Value", 0), Value("Min", 0), Value("Max", 0)),
            Node("Enumeration", "PixelFormat", Entry("BayerRG8", BayerRG8), Entry("Mono8", Mono8),
                Entry("RGB8", Rgb8), Entry("BGR8", Bgr8), Reference("PixelFormat", PixelFormat)));
        Category("AcquisitionControl",
            Node("Enumeration", "AcquisitionMode", Entry("Continuous", 2), Value("Value", 2)),
            Node("Enumeration", "TriggerMode", Entry("Off", 0), Value("Value", 0)),
            Node("Command", "AcquisitionStart", Reference("Acquire", Acquisition, "IntReg", "WO"), Value("CommandValue", 1)),
            Node("Command", "AcquisitionStop", Value("pValue", "AcquireReg"), Value("CommandValue", 0)),
            Node("Boolean", "AcquisitionFrameRateEnable", Reference("RateEnable", RateEnable),
                Value("OnValue", 1), Value("OffValue", 0)),
            Number("AcquisitionFrameRate", FrameRate, 10, 240, "Hz"),
            Node("Float", "ResultingFrameRate", Reference("Measured", RateMeasured, "FloatReg", "RO"), Value("Unit", "Hz")),
            Auto("ExposureAuto", ExposureAuto), Number("ExposureTime", Exposure, 10, 1000000, "us"));
        Category("AnalogControl", Auto("GainAuto", GainAuto), Number("Gain", Gain, 0, 48, "dB"),
            Auto("BalanceWhiteAuto", BalanceWhiteAuto));
        Category("TransportLayerControl", Node("Integer", "PayloadSize", Reference("Payload", PayloadSize, "IntReg", "RO")),
            Node("Integer", "TLParamsLocked", Value("Value", 0), Value("Min", 0), Value("Max", 1)));
        root.Add(Node("Category", "Root", groups.Select(g => Value("pFeature", g.Attribute("Name")!.Value))), groups,
            Node("Port", "Device"));

        using var result = new MemoryStream();
        using (var zip = new ZipArchive(result, ZipArchiveMode.Create, true))
        {
            var entry = zip.CreateEntry(SafeEntryName(model) + ".xml", CompressionLevel.Optimal);
            entry.LastWriteTime = DateTimeOffset.UnixEpoch.AddYears(40);
            using var target = entry.Open();
            new XDocument(root).Save(target);
        }
        return result.ToArray();
    }

    private static XElement Node(string kind, string name, params object[] elements) =>
        new(Ns + kind, new XAttribute("Name", name), new XAttribute("NameSpace", "Standard"), elements);

    private static XElement Value(string name, object value) => new(Ns + name, value);
    private static XElement Entry(string name, int value) => Node("EnumEntry", name, Value("Value", value));
}
