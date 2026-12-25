// Reusable Bosch BMI088 SPI IMU model (Accelerometer + Gyroscope dual-CS on one SPI bus).
// Works identically on DJI C-Board (SPI1: PA4/PB0) and DM-MC02 (SPI2: PC0/PC3_C).
// Connect Accel CS -> @0 and Gyro CS -> @1 (active-low GPIO outputs from MCU).
// Ready for M2 ImuBridge external 6-axis physical truth injection.
using System;
using Antmicro.Renode.Core;
using Antmicro.Renode.Peripherals.SPI;

namespace Antmicro.Renode.Peripherals.Sensors
{
    public class Bmi088SpiSensor : ISPIPeripheral, IGPIOReceiver
    {
        private readonly byte[] accelRegs = new byte[128];
        private readonly byte[] gyroRegs = new byte[128];

        private bool accelCsLow;
        private bool gyroCsLow;
        private int txIndex;
        private bool isRead;
        private byte curReg;
        private short sampleX, sampleY, sampleZ;
        private long latchedSampleUs;

        public long SampleTimeUs { get; set; }
        public event Action<long> VectorRead;

        // Default static stationary state: az = +9.81 m/s^2 (±6g scale), gyro = 0, temp = 23 C
        public short AccelX { get; set; } = 0;
        public short AccelY { get; set; } = 0;
        public short AccelZ { get; set; } = 5467; // 5467 * 0.0017944336 ~= 9.81 m/s^2
        public short GyroX { get; set; } = 0;
        public short GyroY { get; set; } = 0;
        public short GyroZ { get; set; } = 0;

        public Bmi088SpiSensor()
        {
            Reset();
        }

        public void Reset()
        {
            Array.Clear(accelRegs, 0, accelRegs.Length);
            Array.Clear(gyroRegs, 0, gyroRegs.Length);
            accelRegs[0x00] = 0x1E; // ACC_CHIP_ID
            gyroRegs[0x00] = 0x0F;  // GYRO_CHIP_ID
            accelCsLow = false;
            gyroCsLow = false;
            txIndex = 0;
            isRead = false;
            curReg = 0;
        }

        public void OnGPIO(int number, bool value)
        {
            // Active-low chip select: pin 0 = Accel CS, pin 1 = Gyro CS
            if (number == 0)
            {
                bool nowLow = !value;
                if (nowLow != accelCsLow) { accelCsLow = nowLow; txIndex = 0; }
            }
            else if (number == 1)
            {
                bool nowLow = !value;
                if (nowLow != gyroCsLow) { gyroCsLow = nowLow; txIndex = 0; }
            }
        }

        public void FinishTransmission()
        {
            txIndex = 0;
        }

        private byte ReadAccelReg(byte addr)
        {
            switch (addr)
            {
                case 0x00: return 0x1E;
                case 0x12: return (byte)(sampleX & 0xFF);
                case 0x13: return (byte)((sampleX >> 8) & 0xFF);
                case 0x14: return (byte)(sampleY & 0xFF);
                case 0x15: return (byte)((sampleY >> 8) & 0xFF);
                case 0x16: return (byte)(sampleZ & 0xFF);
                case 0x17:
                    if(curReg <= 0x12) VectorRead?.Invoke(latchedSampleUs);
                    return (byte)((sampleZ >> 8) & 0xFF);
                case 0x22: return 0x00; // Temp = 23 C
                case 0x23: return 0x00;
                default: return addr < accelRegs.Length ? accelRegs[addr] : (byte)0;
            }
        }

        private byte ReadGyroReg(byte addr)
        {
            switch (addr)
            {
                case 0x00: return 0x0F;
                case 0x02: return (byte)(sampleX & 0xFF);
                case 0x03: return (byte)((sampleX >> 8) & 0xFF);
                case 0x04: return (byte)(sampleY & 0xFF);
                case 0x05: return (byte)((sampleY >> 8) & 0xFF);
                case 0x06: return (byte)(sampleZ & 0xFF);
                case 0x07:
                    if(curReg <= 0x02) VectorRead?.Invoke(latchedSampleUs);
                    return (byte)((sampleZ >> 8) & 0xFF);
                default: return addr < gyroRegs.Length ? gyroRegs[addr] : (byte)0;
            }
        }

        public byte Transmit(byte data)
        {
            bool isAccel = accelCsLow;
            bool isGyro = gyroCsLow && !accelCsLow;
            if (!isAccel && !isGyro) return 0xFF;

            if (txIndex == 0)
            {
                isRead = (data & 0x80) != 0;
                // A stopped CPU can resume in the middle of a burst. Keep its bytes
                // coherent and sample the newest pose on the next address byte.
                if (isRead)
                {
                    latchedSampleUs = SampleTimeUs;
                    sampleX = isAccel ? AccelX : GyroX;
                    sampleY = isAccel ? AccelY : GyroY;
                    sampleZ = isAccel ? AccelZ : GyroZ;
                }
                curReg = (byte)(data & 0x7F);
                txIndex = 1;
                return 0x00;
            }

            if (isRead)
            {
                if (isAccel)
                {
                    // BMI088 Accel has 1 dummy byte after address (prefix = 2)
                    if (txIndex == 1) { txIndex++; return 0x00; }
                    byte r = ReadAccelReg((byte)(curReg + (txIndex - 2)));
                    txIndex++;
                    return r;
                }
                else
                {
                    // BMI088 Gyro returns data immediately after address (prefix = 1)
                    byte r = ReadGyroReg((byte)(curReg + (txIndex - 1)));
                    txIndex++;
                    return r;
                }
            }
            else
            {
                byte target = (byte)(curReg + (txIndex - 1));
                if (isAccel)
                {
                    if (target == 0x7E && data == 0xB6) { Array.Clear(accelRegs, 0, accelRegs.Length); accelRegs[0x00] = 0x1E; }
                    else if (target < accelRegs.Length) accelRegs[target] = data;
                }
                else
                {
                    if (target == 0x14 && data == 0xB6) { Array.Clear(gyroRegs, 0, gyroRegs.Length); gyroRegs[0x00] = 0x0F; }
                    else if (target < gyroRegs.Length) gyroRegs[target] = data;
                }
                txIndex++;
                return 0x00;
            }
        }
    }
}
