using System;
using Antmicro.Renode.Peripherals.Bus;

namespace Antmicro.Renode.Peripherals.Timers
{
    // Register storage for the buzzer, RGB and heater PWM outputs. These outputs
    // have no HIL consumer. Interrupt/DMA timer use must use a clocked model.
    public sealed class PwmRegisters : IDoubleWordPeripheral, IKnownSize
    {
        public PwmRegisters(uint initialLimit)
        {
            this.initialLimit = initialLimit;
            Reset();
        }

        public uint ReadDoubleWord(long offset) => registers[offset / 4];

        public void WriteDoubleWord(long offset, uint value)
        {
            if(offset == 0x0c && value != 0)
                return; // PWM channels are register-only unless a clocked timer is configured.
            if(offset == 0x10) registers[offset / 4] &= value;
            else if(offset == 0x14) { if((value & 1) != 0) registers[0x24 / 4] = 0; }
            else registers[offset / 4] = value;
        }

        public void Reset()
        {
            Array.Clear(registers, 0, registers.Length);
            registers[0x2c / 4] = initialLimit;
        }

        public long Size => 0x400;
        private readonly uint initialLimit;
        private readonly uint[] registers = new uint[0x400 / 4];
    }
}
