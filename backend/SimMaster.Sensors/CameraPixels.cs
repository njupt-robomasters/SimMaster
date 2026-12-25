using System.Runtime.InteropServices;
using SimMaster.Core;
using SkiaSharp;

namespace SimMaster.Sensors;

internal enum CameraFormat { Rgb8, Bgr8, BayerRG8, Mono8, Yuy2, Mjpeg }

internal static class CameraPixels
{
    public static byte[] Convert(IndustrialFrame frame, CameraFormat format)
    {
        byte[] pixels = frame.Bgra;
        int count = frame.Width * frame.Height;
        if (format == CameraFormat.Mjpeg)
        {
            // Skia reads the borrowed BGRA plane directly. The encoder releases it before the next frame.
            var handle = GCHandle.Alloc(pixels, GCHandleType.Pinned);
            try
            {
                var info = new SKImageInfo(frame.Width, frame.Height, SKColorType.Bgra8888, SKAlphaType.Opaque);
                using var bitmap = new SKPixmap(info, handle.AddrOfPinnedObject(), info.RowBytes);
                using var data = bitmap.Encode(SKEncodedImageFormat.Jpeg, 89);
                return data.ToArray();
            }
            finally { handle.Free(); }
        }
        if (format == CameraFormat.Yuy2) return Yuy2(pixels, count);
        bool rgb = format is CameraFormat.Rgb8 or CameraFormat.Bgr8;
        byte[] dataOut = GC.AllocateUninitializedArray<byte>(count * (rgb ? 3 : 1));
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
                    dataOut[i + 1] = pixels[i * 4 + offset + 3];
                }
            }
        }
        return dataOut;
    }

    private static byte[] Yuy2(byte[] pixels, int count)
    {
        var data = GC.AllocateUninitializedArray<byte>(2 * count);
        for (int i = 0; i < count; i += 2)
        {
            int p = 4 * i;
            int b = pixels[p], g = pixels[p + 1], r = pixels[p + 2];
            int b2 = pixels[p + 4], g2 = pixels[p + 5], r2 = pixels[p + 6];
            data[i * 2] = (byte)(16 + ((66 * r + 129 * g + 25 * b + 128) >> 8));
            data[i * 2 + 2] = (byte)(16 + ((66 * r2 + 129 * g2 + 25 * b2 + 128) >> 8));
            data[i * 2 + 1] = (byte)(128 + ((-38 * (r + r2) - 74 * (g + g2) + 112 * (b + b2) + 256) >> 9));
            data[i * 2 + 3] = (byte)(128 + ((112 * (r + r2) - 94 * (g + g2) - 18 * (b + b2) + 256) >> 9));
        }
        return data;
    }
}
