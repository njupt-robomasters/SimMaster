using System.Buffers;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.Intrinsics;
using System.Runtime.Intrinsics.X86;
using SimMaster.Core;
using SkiaSharp;

namespace SimMaster.Sensors;

internal enum CameraFormat { Rgb8, Bgr8, BayerRG8, Mono8, Yuy2, Mjpeg }

internal static class CameraPixels
{
    private static readonly Vector256<byte> BayerEvenMask256 = Vector256.Create(
        (byte)2, 5, 10, 13, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80,
        2, 5, 10, 13, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80);

    private static readonly Vector256<byte> BayerOddMask256 = Vector256.Create(
        (byte)1, 4, 9, 12, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80,
        1, 4, 9, 12, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80);

    private static readonly Vector128<byte> BayerEvenMask128 = Vector128.Create(
        (byte)2, 5, 10, 13, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);

    private static readonly Vector128<byte> BayerOddMask128 = Vector128.Create(
        (byte)1, 4, 9, 12, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);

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

        int count = checked(frame.Width * frame.Height);
        if (format == CameraFormat.BayerRG8 && frame.BayerRg8 is { Length: > 0 } rawBayer && rawBayer.Length >= count)
        {
            EnsureCapacity(ref destination, count);
            Buffer.BlockCopy(rawBayer, 0, destination!, 0, count);
            return count;
        }

        byte[]? rentedBgra = null;
        byte[] pixels = frame.Bgra;
        if (pixels.Length < count * 4)
        {
            if (frame.BayerRg8 is { Length: > 0 } bayerSrc && bayerSrc.Length >= count)
            {
                rentedBgra = ArrayPool<byte>.Shared.Rent(count * 4);
                DebayerRg8ToBgra(bayerSrc.AsSpan(0, count), rentedBgra.AsSpan(0, count * 4), frame.Width, frame.Height);
                pixels = rentedBgra;
            }
            else
            {
                return 0;
            }
        }

        try
        {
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
                WriteRgbOrBgr(pixels, count, dataOut, isRgb: format == CameraFormat.Rgb8);
            }
            else if (format == CameraFormat.Mono8)
            {
                WriteMono8(pixels, count, dataOut);
            }
            else
            {
                WriteBayerRg8(pixels, frame.Width, frame.Height, dataOut);
            }
            return outputLength;
        }
        finally
        {
            if (rentedBgra is not null)
                ArrayPool<byte>.Shared.Return(rentedBgra);
        }
    }

    internal static void DebayerRg8ToBgra(ReadOnlySpan<byte> bayer, Span<byte> bgra, int width, int height)
    {
        if (width <= 0 || height <= 0 || bayer.Length < width * height || bgra.Length < width * height * 4)
            return;

        ref byte src = ref MemoryMarshal.GetReference(bayer);
        ref byte dst = ref MemoryMarshal.GetReference(bgra);
        int maxY = height - 1;
        int maxX = width - 1;

        for (int y = 0; y < height; y++)
        {
            int yEven = y & ~1;
            int yOdd = Math.Min(yEven + 1, maxY);
            int rowEven = yEven * width;
            int rowOdd = yOdd * width;
            int dstRow = y * width * 4;

            for (int x = 0; x < width; x++)
            {
                int xEven = x & ~1;
                int xOdd = Math.Min(xEven + 1, maxX);
                byte r = Unsafe.Add(ref src, rowEven + xEven);
                byte g1 = Unsafe.Add(ref src, rowEven + xOdd);
                byte g2 = Unsafe.Add(ref src, rowOdd + xEven);
                byte b = Unsafe.Add(ref src, rowOdd + xOdd);
                byte g = (byte)((g1 + g2 + 1) >> 1);
                int o = dstRow + x * 4;
                Unsafe.Add(ref dst, o) = b;
                Unsafe.Add(ref dst, o + 1) = g;
                Unsafe.Add(ref dst, o + 2) = r;
                Unsafe.Add(ref dst, o + 3) = 255;
            }
        }
    }

    private static void WriteBayerRg8(byte[] pixels, int width, int height, byte[] dataOut)
    {
        ref byte srcBase = ref MemoryMarshal.GetArrayDataReference(pixels);
        ref byte dstBase = ref MemoryMarshal.GetArrayDataReference(dataOut);

        if (Avx2.IsSupported)
        {
            var maskEven = BayerEvenMask256;
            var maskOdd = BayerOddMask256;
            for (int y = 0; y < height; y++)
            {
                bool odd = (y & 1) != 0;
                var mask = odd ? maskOdd : maskEven;
                int rowSrcOffset = y * width * 4;
                ref byte dstRow = ref Unsafe.Add(ref dstBase, y * width);
                int x = 0;
                int simdEnd = width - 8;
                for (; x <= simdEnd; x += 8)
                {
                    var v = Vector256.LoadUnsafe(ref srcBase, (nuint)(rowSrcOffset + x * 4));
                    var s = Avx2.Shuffle(v, mask).AsUInt32();
                    Unsafe.WriteUnaligned(ref Unsafe.Add(ref dstRow, x), s.GetElement(0));
                    Unsafe.WriteUnaligned(ref Unsafe.Add(ref dstRow, x + 4), s.GetElement(4));
                }
                int offset = odd ? 1 : 2;
                for (; x < width; x += 2)
                {
                    int p = rowSrcOffset + x * 4 + offset;
                    Unsafe.Add(ref dstRow, x) = Unsafe.Add(ref srcBase, p);
                    if (x + 1 < width)
                        Unsafe.Add(ref dstRow, x + 1) = Unsafe.Add(ref srcBase, p + 3);
                }
            }
            return;
        }

        if (Vector128.IsHardwareAccelerated)
        {
            var maskEven = BayerEvenMask128;
            var maskOdd = BayerOddMask128;
            for (int y = 0; y < height; y++)
            {
                bool odd = (y & 1) != 0;
                var mask = odd ? maskOdd : maskEven;
                int rowSrcOffset = y * width * 4;
                ref byte dstRow = ref Unsafe.Add(ref dstBase, y * width);
                int x = 0;
                int simdEnd = width - 4;
                for (; x <= simdEnd; x += 4)
                {
                    var v = Vector128.LoadUnsafe(ref srcBase, (nuint)(rowSrcOffset + x * 4));
                    var s = Vector128.Shuffle(v, mask).AsUInt32();
                    Unsafe.WriteUnaligned(ref Unsafe.Add(ref dstRow, x), s.GetElement(0));
                }
                int offset = odd ? 1 : 2;
                for (; x < width; x += 2)
                {
                    int p = rowSrcOffset + x * 4 + offset;
                    Unsafe.Add(ref dstRow, x) = Unsafe.Add(ref srcBase, p);
                    if (x + 1 < width)
                        Unsafe.Add(ref dstRow, x + 1) = Unsafe.Add(ref srcBase, p + 3);
                }
            }
            return;
        }

        for (int y = 0; y < height; y++)
        {
            int offset = 2 - (y & 1);
            int rowSrcOffset = y * width * 4;
            ref byte dstRow = ref Unsafe.Add(ref dstBase, y * width);
            for (int x = 0; x < width; x += 2)
            {
                int p = rowSrcOffset + x * 4 + offset;
                Unsafe.Add(ref dstRow, x) = Unsafe.Add(ref srcBase, p);
                if (x + 1 < width)
                    Unsafe.Add(ref dstRow, x + 1) = Unsafe.Add(ref srcBase, p + 3);
            }
        }
    }

    private static void WriteRgbOrBgr(byte[] pixels, int count, byte[] dataOut, bool isRgb)
    {
        ref byte src = ref MemoryMarshal.GetArrayDataReference(pixels);
        ref byte dst = ref MemoryMarshal.GetArrayDataReference(dataOut);
        int s = 0, d = 0;
        if (isRgb)
        {
            for (int i = 0; i < count; i++, s += 4, d += 3)
            {
                Unsafe.Add(ref dst, d) = Unsafe.Add(ref src, s + 2);
                Unsafe.Add(ref dst, d + 1) = Unsafe.Add(ref src, s + 1);
                Unsafe.Add(ref dst, d + 2) = Unsafe.Add(ref src, s);
            }
        }
        else
        {
            for (int i = 0; i < count; i++, s += 4, d += 3)
            {
                Unsafe.Add(ref dst, d) = Unsafe.Add(ref src, s);
                Unsafe.Add(ref dst, d + 1) = Unsafe.Add(ref src, s + 1);
                Unsafe.Add(ref dst, d + 2) = Unsafe.Add(ref src, s + 2);
            }
        }
    }

    private static void WriteMono8(byte[] pixels, int count, byte[] dataOut)
    {
        ref byte src = ref MemoryMarshal.GetArrayDataReference(pixels);
        ref byte dst = ref MemoryMarshal.GetArrayDataReference(dataOut);
        int s = 0;
        for (int i = 0; i < count; i++, s += 4)
        {
            int b = Unsafe.Add(ref src, s);
            int g = Unsafe.Add(ref src, s + 1);
            int r = Unsafe.Add(ref src, s + 2);
            Unsafe.Add(ref dst, i) = (byte)((29 * b + 150 * g + 77 * r + 128) >> 8);
        }
    }

    private static void EnsureCapacity(ref byte[]? buffer, int required)
    {
        if (buffer is null || buffer.Length < required)
            buffer = GC.AllocateUninitializedArray<byte>(required);
    }

    private static void WriteYuy2(byte[] pixels, int count, byte[] data)
    {
        ref byte src = ref MemoryMarshal.GetArrayDataReference(pixels);
        ref byte dst = ref MemoryMarshal.GetArrayDataReference(data);
        int pairsEnd = count & ~1;
        for (int i = 0; i < pairsEnd; i += 2)
        {
            int p = 4 * i;
            int b = Unsafe.Add(ref src, p), g = Unsafe.Add(ref src, p + 1), r = Unsafe.Add(ref src, p + 2);
            int b2 = Unsafe.Add(ref src, p + 4), g2 = Unsafe.Add(ref src, p + 5), r2 = Unsafe.Add(ref src, p + 6);
            int o = i * 2;
            Unsafe.Add(ref dst, o) = (byte)(16 + ((66 * r + 129 * g + 25 * b + 128) >> 8));
            Unsafe.Add(ref dst, o + 2) = (byte)(16 + ((66 * r2 + 129 * g2 + 25 * b2 + 128) >> 8));
            Unsafe.Add(ref dst, o + 1) = (byte)(128 + ((-38 * (r + r2) - 74 * (g + g2) + 112 * (b + b2) + 256) >> 9));
            Unsafe.Add(ref dst, o + 3) = (byte)(128 + ((112 * (r + r2) - 94 * (g + g2) - 18 * (b + b2) + 256) >> 9));
        }
        if (pairsEnd < count)
        {
            int p = 4 * pairsEnd;
            int b = Unsafe.Add(ref src, p), g = Unsafe.Add(ref src, p + 1), r = Unsafe.Add(ref src, p + 2);
            int o = pairsEnd * 2;
            Unsafe.Add(ref dst, o) = (byte)(16 + ((66 * r + 129 * g + 25 * b + 128) >> 8));
            Unsafe.Add(ref dst, o + 1) = 128;
        }
    }
}
