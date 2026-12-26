namespace SimMaster.Core;

public sealed record IndustrialCameraSettings(
    int Width = 1440, int Height = 1080, int Fps = 120, double ExposureUs = 2000, double GainDb = 0)
{
    public void Validate()
    {
        if (Width is < 64 or > 1440 || (Width & 1) != 0) throw new ArgumentOutOfRangeException(nameof(Width));
        if (Height is < 64 or > 1080 || (Height & 1) != 0) throw new ArgumentOutOfRangeException(nameof(Height));
        if (Fps is < 10 or > 240) throw new ArgumentOutOfRangeException(nameof(Fps));
        if (!double.IsFinite(ExposureUs) || ExposureUs is < 10 or > 1_000_000)
            throw new ArgumentOutOfRangeException(nameof(ExposureUs));
        if (!double.IsFinite(GainDb) || GainDb is < 0 or > 48) throw new ArgumentOutOfRangeException(nameof(GainDb));
    }
}

/// <summary>Pixels are borrowed for the duration of the synchronous frame callback.</summary>
public sealed record IndustrialFrame(
    int Width,
    int Height,
    long TimestampNs,
    byte[] Bgra,
    byte[]? EncodedMjpeg = null,
    byte[]? BayerRg8 = null);
