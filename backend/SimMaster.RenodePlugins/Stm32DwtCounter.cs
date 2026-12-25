// Minimal Cortex-M DWT Cycle Counter peripheral for Renode.
// Compatible with STM32F4 (168 MHz) and STM32H7 (520 MHz, with LAR unlock).
using System;
using Antmicro.Renode.Core;
using Antmicro.Renode.Peripherals.Bus;
using Antmicro.Renode.Peripherals.CPU;
using Antmicro.Renode.Time;

namespace Antmicro.Renode.Peripherals.Timers
{
    public class Stm32DwtCounter : IDoubleWordPeripheral, IKnownSize
    {
        private readonly IMachine machine;
        private readonly ICPU cpu;
        private readonly ulong frequency;
        private uint ctrl;
        private uint baseCycles;
        private TimeInterval startTime;
        private bool unlocked = true;

        public Stm32DwtCounter(IMachine machine, ulong frequency = 168000000, ICPU cpu = null)
        {
            this.machine = machine;
            this.cpu = cpu;
            this.frequency = frequency;
            Reset();
        }

        public long Size => 0x1000;

        public void Reset()
        {
            ctrl = 0x40000000;
            baseCycles = 0;
            startTime = TimeInterval.Empty;
            unlocked = true;
        }

        private TimeInterval Now()
        {
            // MC02 polls CYCCNT inside its 1 kHz control loop. Account for
            // instructions since the last scheduled peripheral event first.
            if (cpu?.OnPossessedThread == true) cpu.SyncTime();
            // Peripheral time excludes intervals spent halted under SWD.
            return machine.ClockSource.CurrentValue;
        }

        private uint CurrentCycles()
        {
            if ((ctrl & 1u) == 0u)
                return baseCycles;
            var elapsed = Now() - startTime;
            var ticks = (ulong)(elapsed.TotalSeconds * frequency);
            return unchecked(baseCycles + (uint)ticks);
        }

        public uint ReadDoubleWord(long offset)
        {
            switch (offset)
            {
                case 0x000: return ctrl;
                case 0x004: return CurrentCycles();
                case 0xFB4: return unlocked ? 0x01u : 0x03u; // LSR
                default: return 0u;
            }
        }

        public void WriteDoubleWord(long offset, uint value)
        {
            switch (offset)
            {
                case 0x000:
                    var wasEnabled = (ctrl & 1u) != 0u;
                    var nowEnabled = (value & 1u) != 0u;
                    if (wasEnabled && !nowEnabled)
                    {
                        baseCycles = CurrentCycles();
                    }
                    else if (!wasEnabled && nowEnabled)
                    {
                        startTime = Now();
                    }
                    ctrl = (value & 0x0FFFFFFFu) | 0x40000000u;
                    break;
                case 0x004:
                    baseCycles = value;
                    startTime = Now();
                    break;
                case 0xFB0: // LAR (used by STM32H7 Cortex-M7)
                    unlocked = (value == 0xC5ACCE55u);
                    break;
            }
        }
    }
}
