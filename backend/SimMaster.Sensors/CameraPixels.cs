using System.Runtime.InteropServices;
using SimMaster.Core;
using SkiaSharp;

namespace SimMaster.Sensors;

internal enum CameraFormat { Rgb8, Bgr8, BayerRG8, Mono8, Yuy2, Mjpeg }

internal static class CameraPixels
{
    public static byte[] Convert(IndustrialFrame frame, CameraFormat format)
    {
        if (format == CameraFormat.Mjpeg && frame.EncodedMjpeg is { Length: > 0 } passthrough)
            return passthrough;
        byte[]? buffer = null;
        int length = ConvertInto(frame, format, ref buffer);
        if (length == 0 || buffer is null) return [];
        if (buffer.Length == length) return buffer;
        var exact = GC.AllocateUninitializedArray<byte>(length);
        Buffer.BlockCopy(buffer, 0, exact, 0, length);
        return exact;
    }

    public static int ConvertInto(IndustrialFrame frame, CameraFormat format, ref byte[]? destination)
    {
        if (frame.Width <= 0 || frame.Height <= 0) return 0;
        if (format == CameraFormat.Mjpeg && frame.EncodedMjpeg is { Length: > 0 } passthrough)
        {
            EnsureCapacity(ref destination, passthrough.Length);
            Buffer.BlockCopy(passthrough, 0, destination!, 0, passthrough.Length);
            return passthrough.Length;
        }

        byte[] pixels = frame.Bgra;
        int count = checked(frame.Width * frame.Height);
        if (pixels.Length < count * 4) return 0;

        if (format == CameraFormat.Mjpeg)
        {
            // Skia reads the borrowed BGRA plane directly. The encoder releases it before the next frame.
            var handle = GCHandle.Alloc(pixels, GCHandleType.Pinned);
            try
            {
                var info = new SKImageInfo(frame.Width, frame.Height, SKColorType.Bgra8888, SKAlphaType.Opaque);
                using var bitmap = new SKPixmap(info, handle.AddrOfPinnedObject(), info.RowBytes);
                using var data = bitmap.Encode(SKEncodedImageFormat.Jpeg, 89);
                if (data is null || data.Size <= 0) return 0;
                int size = checked((int)data.Size);
                EnsureCapacity(ref destination, size);
                Marshal.Copy(data.Data, destination!, 0, size);
                return size;
            }
            finally { handle.Free(); }
        }

        if (format == CameraFormat.Yuy2)
        {
            int required = count * 2;
            EnsureCapacity(ref destination, required);
            WriteYuy2(pixels, count, destination!);
            return required;
        }

        bool rgb = format is CameraFormat.Rgb8 or CameraFormat.Bgr8;
        int outputLength = count * (rgb ? 3 : 1);
        EnsureCapacity(ref destination, outputLength);
        byte[] dataOut = destination!;

        if (rgb)
        {
            int first = format == CameraFormat.Rgb8 ? 2 : 0;
            for (int i = 0; i < count; i++)
            {
                dataOut[3 * i] = pixels[4 * i + first];
                dataOut[3 * i + 1] = pixels[4 * i + 1];
                dataOut[3 * i + 2] = pixels[4 * i + 2 - first];
            }
        }
        else if (format == CameraFormat.Mono8)
        {
            for (int i = 0; i < count; i++)
                dataOut[i] = (byte)((29 * pixels[4 * i] + 150 * pixels[4 * i + 1] + 77 * pixels[4 * i + 2] + 128) >> 8);
        }
        else
        {
            for (int y = 0; y < frame.Height; y++)
            {
                int offset = 2 - (y & 1);
                int end = (y + 1) * frame.Width;
                for (int i = y * frame.Width; i < end; i += 2)
                {
                    dataOut[i] = pixels[i * 4 + offset];
                    if (i + 1 < end)
                        dataOut[i + 1] = pixels[i * 4 + offset + 3];
                }
            }
        }
        return outputLength;
    }

    private static void EnsureCapacity(ref byte[]? buffer, int required)
    {
        if (buffer is null || buffer.Length < required)
            buffer = GC.AllocateUninitializedArray<byte>(required);
    }

    private static void WriteYuy2(byte[] pixels, int count, byte[] data)
    {
        int pairsEnd = count & ~1;
        for (int i = 0; i < pairsEnd; i += 2)
        {
            int p = 4 * i;
            int b = pixels[p], g = pixels[p + 1], r = pixels[p + 2];
            int b2 = pixels[p + 4], g2 = pixels[p + 5], r2 = pixels[p + 6];
            data[i * 2] = (byte)(16 + ((66 * r + 129 * g + 25 * b + 128) >> 8));
            data[i * 2 + 2] = (byte)(16 + ((66 * r2 + 129 * g2 + 25 * b2 + 128) >> 8));
            data[i * 2 + 1] = (byte)(128 + ((-38 * (r + r2) - 74 * (g + g2) + 112 * (b + b2) + 256) >> 9));
            data[i * 2 + 3] = (byte)(128 + ((112 * (r + r2) - 94 * (g + g2) - 18 * (b + b2) + 256) >> 9));
        }
        if (pairsEnd < count)
        {
            int p = 4 * pairsEnd;
            int b = pixels[p], g = pixels[p + 1], r = pixels[p + 2];
            data[pairsEnd * 2] = (byte)(16 + ((66 * r + 129 * g + 25 * b + 128) >> 8));
            data[pairsEnd * 2 + 1] = 128;
        }
    }
}
