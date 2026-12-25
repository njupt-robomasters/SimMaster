using static System.Buffers.Binary.BinaryPrimitives;

namespace SimMaster.Mcu;

public readonly record struct Vt13State(int Mode = 0, float LeftX = 0, float LeftY = 0, float RightX = 0,
    float RightY = 0, float Wheel = 0, bool Pause = false, bool Fn1 = false, bool Fn2 = false, bool Trigger = false,
    short MouseX = 0, short MouseY = 0, short MouseZ = 0, bool MouseLeft = false, bool MouseRight = false,
    bool MouseMiddle = false, ushort Keys = 0, bool Disconnected = false)
{
    internal Vt13State WithKeyboardMouse(Vt13State input)
    {
        static short Add(short a, short b) => (short)Math.Clamp(a + b, short.MinValue, short.MaxValue);
        return this with
        {
            MouseX = Add(MouseX, input.MouseX), MouseY = Add(MouseY, input.MouseY), MouseZ = Add(MouseZ, input.MouseZ),
            MouseLeft = MouseLeft || input.MouseLeft, MouseMiddle = MouseMiddle || input.MouseMiddle,
            MouseRight = MouseRight || input.MouseRight, Keys = (ushort)(Keys | input.Keys)
        };
    }

    internal Vt13State WithoutMotion() => this with { MouseX = 0, MouseY = 0, MouseZ = 0 };

    public byte[] Encode()
    {
        static ulong Axis(float value) => (ulong)Math.Round(1024 + 660 * Math.Clamp(value, -1, 1));
        static ulong Bit(bool value, int shift) => value ? 1UL << shift : 0;
        byte[] data = new byte[21];
        data[0] = 0xa9;
        data[1] = 0x53;
        ulong sticks = Axis(RightX) | Axis(RightY) << 11 | Axis(LeftY) << 22 | Axis(LeftX) << 33
            | (ulong)Math.Clamp(Mode, 0, 2) << 44 | Bit(Pause, 46) | Bit(Fn1, 47) | Bit(Fn2, 48)
            | Axis(Wheel) << 49 | Bit(Trigger, 60);
        WriteUInt64LittleEndian(data.AsSpan(2), sticks);
        WriteInt16LittleEndian(data.AsSpan(10), MouseX);
        WriteInt16LittleEndian(data.AsSpan(12), MouseY);
        WriteInt16LittleEndian(data.AsSpan(14), MouseZ);
        data[16] = (byte)(Bit(MouseLeft, 0) | Bit(MouseRight, 2) | Bit(MouseMiddle, 4));
        WriteUInt16LittleEndian(data.AsSpan(17), Keys);
        WriteUInt16LittleEndian(data.AsSpan(19), RefereeLink.Crc16(data.AsSpan(0, 19)));
        return data;
    }
}
