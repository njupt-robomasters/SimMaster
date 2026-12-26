// Minimal Cortex-M DWT Cycle Counter peripheral for Renode.
// Compatible with STM32F4 (168 MHz) and STM32H7 (520 MHz, with LAR unlock).
// Interpolates sub-quantum virtual cycles from TranslationCPU.ExecutedInstructions
// so tight CYCCNT polling loops avoid hundreds of thousands of SyncTime() calls/sec.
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
        private readonly TranslationCPU translationCpu;
        private readonly ulong frequency;
        private readonly double cyclesPerNs;
        private uint ctrl;
        private uint baseCycles;
        private TimeInterval startTime;
        private TimeInterval lastClockValue;
        private ulong lastClockIns;
        private ulong lastMonotonicTicks;
        private bool unlocked = true;

        public Stm32DwtCounter(IMachine machine, ulong frequency = 168000000, ICPU cpu = null)
        {
            this.machine = machine;
            this.cpu = cpu;
            translationCpu = cpu as TranslationCPU;
            this.frequency = frequency;
            cyclesPerNs = frequency * 1e-9;
            Reset();
        }

        public long Size => 0x1000;

        public void Reset()
        {
            ctrl = 0x40000000;
            baseCycles = 0;
            startTime = TimeInterval.Empty;
            lastClockValue = TimeInterval.Empty;
            lastClockIns = 0;
            lastMonotonicTicks = 0;
            unlocked = true;
        }

        private TimeInterval SyncAndNow()
        {
            if (cpu?.OnPossessedThread == true) cpu.SyncTime();
            var now = machine.ClockSource.CurrentValue;
            lastClockValue = now;
            lastClockIns = translationCpu?.ExecutedInstructions ?? 0UL;
            return now;
        }

        private uint CurrentCycles()
        {
            if ((ctrl & 1u) == 0u)
                return baseCycles;

            if (translationCpu != null && translationCpu.OnPossessedThread)
            {
                var clockNow = machine.ClockSource.CurrentValue;
                ulong ins = translationCpu.ExecutedInstructions;
                if (clockNow != lastClockValue || ins < lastClockIns)
                {
                    lastClockValue = clockNow;
                    lastClockIns = ins;
                }
                if (clockNow < startTime)
                {
                    startTime = clockNow;
                    lastMonotonicTicks = 0;
                }
                ulong mips = (ulong)Math.Max(1u, translationCpu.PerformanceInMips);
                ulong baseNs = (ulong)(clockNow - startTime).TotalNanoseconds;
                ulong extraNs = ((ins - lastClockIns) * 1000UL) / mips;
                ulong elapsedNs = baseNs + extraNs;
                ulong secs = elapsedNs / 1_000_000_000UL;
                ulong remNs = elapsedNs - secs * 1_000_000_000UL;
                ulong ticks = secs * frequency + (ulong)(remNs * cyclesPerNs);
                if (ticks < lastMonotonicTicks) ticks = lastMonotonicTicks;
                else lastMonotonicTicks = ticks;
                return unchecked(baseCycles + (uint)ticks);
            }

            var elapsed = SyncAndNow() - startTime;
            var fallbackTicks = (ulong)(elapsed.TotalSeconds * frequency);
            return unchecked(baseCycles + (uint)fallbackTicks);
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
                        startTime = SyncAndNow();
                        lastMonotonicTicks = 0;
                    }
                    ctrl = (value & 0x0FFFFFFFu) | 0x40000000u;
                    break;
                case 0x004:
                    baseCycles = value;
                    startTime = SyncAndNow();
                    lastMonotonicTicks = 0;
                    break;
                case 0xFB0: // LAR (used by STM32H7 Cortex-M7)
                    unlocked = (value == 0xC5ACCE55u);
                    break;
            }
        }
    }
}
