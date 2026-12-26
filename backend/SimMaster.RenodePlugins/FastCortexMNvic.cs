using System;
using System.Reflection;
using Antmicro.Renode.Core;
using Antmicro.Renode.Peripherals.Bus;
using Antmicro.Renode.Peripherals.CPU;
using Antmicro.Renode.Time;

namespace Antmicro.Renode.Peripherals.IRQControllers
{
    // Preserves stock Renode NVIC interrupt, priority, MPU and SysTick timer behavior
    // while serving tight SysTick->LOAD (0x14) and SysTick->VAL (0x18) busy-wait polls
    // in O(1) without RegisterCollection lock dispatch, SyncTime() storms or LimitTimer
    // delegate allocations.
    public sealed class FastCortexMNvic : NVIC, IDoubleWordPeripheral
    {
        private const long SysTickControlOffset = 0x10;
        private const long SysTickReloadOffset = 0x14;
        private const long SysTickValueOffset = 0x18;
        private const uint SysTickReloadMask = 0x00FFFFFFu;

        private static readonly FieldInfo CpuField =
            typeof(NVIC).GetField("cpu", BindingFlags.NonPublic | BindingFlags.Instance);

        private readonly IMachine machine;
        private readonly ulong systickFreq;
        private readonly double cyclesPerNs;
        private TranslationCPU cachedCpu;
        private uint cachedReload;
        private bool systickEnabled;
        private TimeInterval systickAnchorTime;
        private TimeInterval lastClockValue;
        private ulong lastClockIns;

        public FastCortexMNvic(IMachine machine, ulong systickFrequency = 0x800000, byte priorityMask = 0xFF,
            bool haltSystickOnDeepSleep = false)
            : base(machine, systickFrequency, priorityMask, haltSystickOnDeepSleep)
        {
            this.machine = machine;
            systickFreq = systickFrequency > 0 ? systickFrequency : 0x800000UL;
            cyclesPerNs = systickFreq * 1e-9;
            ResetFastState();
        }

        private void ResetFastState()
        {
            cachedReload = 0;
            systickEnabled = false;
            systickAnchorTime = TimeInterval.Empty;
            lastClockValue = TimeInterval.Empty;
            lastClockIns = 0;
        }

        private TranslationCPU ResolveCpu()
        {
            var cpu = cachedCpu;
            if (cpu != null) return cpu;
            cpu = CpuField?.GetValue(this) as TranslationCPU;
            if (cpu != null) cachedCpu = cpu;
            return cpu;
        }

        public new void Reset()
        {
            base.Reset();
            ResetFastState();
        }

        uint IDoubleWordPeripheral.ReadDoubleWord(long offset) => ReadFast(offset);

        public new uint ReadDoubleWord(long offset) => ReadFast(offset);

        private uint ReadFast(long offset)
        {
            if (offset == SysTickReloadOffset)
                return cachedReload;

            if (offset == SysTickValueOffset)
                return ReadSysTickValueFast();

            return base.ReadDoubleWord(offset);
        }

        private uint ReadSysTickValueFast()
        {
            if (!systickEnabled || cachedReload == 0)
                return 0u;

            var cpu = ResolveCpu();
            if (cpu == null || !cpu.OnPossessedThread)
                return base.ReadDoubleWord(SysTickValueOffset);

            var clockNow = machine.ClockSource.CurrentValue;
            ulong ins = cpu.ExecutedInstructions;
            if (clockNow != lastClockValue || ins < lastClockIns)
            {
                lastClockValue = clockNow;
                lastClockIns = ins;
            }

            if (clockNow < systickAnchorTime)
                systickAnchorTime = clockNow;

            ulong mips = (ulong)Math.Max(1u, cpu.PerformanceInMips);
            ulong deltaIns = ins - lastClockIns;
            ulong baseNs = (ulong)(clockNow - systickAnchorTime).TotalNanoseconds;
            ulong elapsedNs = baseNs + (deltaIns * 1000UL) / mips;
            ulong period = (ulong)cachedReload + 1UL;
            ulong secs = elapsedNs / 1_000_000_000UL;
            ulong remNs = elapsedNs - secs * 1_000_000_000UL;
            ulong totalCycles = secs * systickFreq + (ulong)(remNs * cyclesPerNs);
            uint phase = (uint)(totalCycles % period);
            return phase == 0u ? cachedReload : (uint)(cachedReload - phase);
        }

        void IDoubleWordPeripheral.WriteDoubleWord(long offset, uint value) => WriteFast(offset, value);

        public new void WriteDoubleWord(long offset, uint value) => WriteFast(offset, value);

        private void WriteFast(long offset, uint value)
        {
            base.WriteDoubleWord(offset, value);

            if (offset == SysTickReloadOffset)
            {
                cachedReload = value & SysTickReloadMask;
            }
            else if (offset == SysTickControlOffset)
            {
                bool nowEnabled = (value & 1u) != 0u;
                if (nowEnabled && !systickEnabled)
                    SyncAnchor();
                systickEnabled = nowEnabled;
            }
            else if (offset == SysTickValueOffset)
            {
                // Writing any value to CVR clears the counter and reloads from RVR on next clock.
                SyncAnchor();
            }
        }

        private void SyncAnchor()
        {
            var cpu = ResolveCpu();
            if (cpu != null && cpu.OnPossessedThread)
                cpu.SyncTime();
            systickAnchorTime = machine.ClockSource.CurrentValue;
            lastClockValue = systickAnchorTime;
            lastClockIns = cpu?.ExecutedInstructions ?? 0UL;
        }
    }
}
