using System;
using Antmicro.Renode.Core;
using Antmicro.Renode.Core.Structure;
using Antmicro.Renode.Peripherals.Bus;

namespace Antmicro.Renode.Peripherals.SPI
{
    // F407 SPI1 polling master. Transfers complete synchronously, as in STM32SPI.
    // One receive data register models RXNE/OVR without a register-field framework.
    public sealed class F407Spi : NullRegistrationPointPeripheralContainer<ISPIPeripheral>,
        IBytePeripheral, IWordPeripheral, IDoubleWordPeripheral, IKnownSize
    {
        private uint cr1, cr2, crcPolynomial, i2sConfig, i2sPrescaler;
        private ushort received;
        private bool rxne, overrun, dataRead;

        public F407Spi(IMachine machine) : base(machine) { Reset(); }

        public GPIO IRQ { get; } = new GPIO();
        public long Size => 0x400;

        public override void Reset()
        {
            cr1 = cr2 = i2sConfig = 0;
            crcPolynomial = 7;
            i2sPrescaler = 2;
            received = 0;
            rxne = overrun = dataRead = false;
            IRQ.Unset();
        }

        public byte ReadByte(long offset) => (byte)ReadDoubleWord(offset);
        public ushort ReadWord(long offset) => (ushort)ReadDoubleWord(offset);
        public void WriteByte(long offset, byte value) => WriteDoubleWord(offset, value);
        public void WriteWord(long offset, ushort value) => WriteDoubleWord(offset, value);

        public uint ReadDoubleWord(long offset)
        {
            switch(offset)
            {
                case 0x00: return cr1;
                case 0x04: return cr2;
                case 0x08:
                    uint status = 2u | (rxne ? 1u : 0u) | (overrun ? 0x40u : 0u);
                    // RM0090 clears OVR with a DR read followed by an SR read.
                    if(dataRead) { overrun = false; dataRead = false; UpdateIrq(); }
                    return status;
                case 0x0c:
                    rxne = false;
                    dataRead = true;
                    UpdateIrq();
                    return received;
                case 0x10: return crcPolynomial;
                case 0x14: case 0x18: return 0;
                case 0x1c: return i2sConfig;
                case 0x20: return i2sPrescaler;
                default: return 0;
            }
        }

        public void WriteDoubleWord(long offset, uint value)
        {
            switch(offset)
            {
                case 0x00:
                    if((value & 0xe400) != 0)
                        throw new InvalidOperationException("F407Spi requires full-duplex mode without CRC");
                    cr1 = value & 0xffff;
                    break;
                case 0x04:
                    if((value & 3) != 0)
                        throw new InvalidOperationException("F407Spi polling model does not implement DMA");
                    cr2 = value & 0xf7;
                    break;
                case 0x0c:
                    Transfer((ushort)value);
                    break;
                case 0x10: crcPolynomial = value & 0xffff; break;
                case 0x1c:
                    if((value & 0x800) != 0)
                        throw new InvalidOperationException("F407Spi does not implement I2S mode");
                    i2sConfig = value & 0xfff;
                    break;
                case 0x20: i2sPrescaler = value & 0x3ff; break;
            }
            UpdateIrq();
        }

        private void Transfer(ushort value)
        {
            if((cr1 & 0x40) == 0) return;
            if((cr1 & 4) == 0)
                throw new InvalidOperationException("F407Spi requires master mode");
            var peripheral = RegisteredPeripheral;
            ushort response;
            if((cr1 & 0x800) != 0)
            {
                response = (ushort)((peripheral == null ? 0 : peripheral.Transmit((byte)(value >> 8))) << 8);
                response |= peripheral == null ? (byte)0 : peripheral.Transmit((byte)value);
            }
            else response = peripheral == null ? (byte)0 : peripheral.Transmit((byte)value);
            if(rxne) overrun = true;
            else { received = response; rxne = true; }
            dataRead = false;
        }

        private void UpdateIrq()
        {
            IRQ.Set((cr1 & 0x40) != 0 && ((cr2 & 0x80) != 0 ||
                (rxne && (cr2 & 0x40) != 0) || (overrun && (cr2 & 0x20) != 0)));
        }
    }
}
