using System;
using System.Collections.Generic;
using System.Reflection;
using Antmicro.Renode.Core;
using Antmicro.Renode.Peripherals.Bus;
using Antmicro.Renode.Peripherals.CPU;
using Antmicro.Renode.Time;

namespace Antmicro.Renode.Peripherals.IRQControllers
{
    // Renode owns SysTick resets, reloads, interrupt delivery and COUNTFLAG.
    // Only interpolate reads inside an unchanged clock grant.
    public sealed class FastCortexMNvic : NVIC, IDoubleWordPeripheral
    {
        private const long SysTickControlOffset = 0x10;
        private const long SysTickReloadOffset = 0x14;
        private const long SysTickValueOffset = 0x18;
        private const uint SysTickReloadMask = 0x00FFFFFFu;
        private const long InterruptControlStateOffset = 0xD04;
        private const uint ReturnToBase = 1u << 11;

        private static readonly FieldInfo CpuField =
            typeof(NVIC).GetField("cpu", BindingFlags.NonPublic | BindingFlags.Instance);
        private static readonly FieldInfo PendingField = InterruptField("pendingIRQs");
        private static FieldInfo InterruptField(string name) =>
            typeof(NVIC).GetField(name, BindingFlags.NonPublic | BindingFlags.Instance)
            ?? throw new MissingFieldException(nameof(NVIC), name);

        private readonly IMachine machine;
        private readonly ulong systickFreq;
        private TranslationCPU cachedCpu;
        private uint cachedReload, sampledValue;
        private bool systickEnabled;
        private TimeInterval sampledClock;
        private ulong sampledInstructions;
        private readonly object interruptGate;
        private readonly PendingInterrupts pending;
        private readonly Stack<int> active;

        public FastCortexMNvic(IMachine machine, ulong systickFrequency = 0x800000, byte priorityMask = 0xFF,
            bool haltSystickOnDeepSleep = false)
            : base(machine, systickFrequency, priorityMask, haltSystickOnDeepSleep)
        {
            this.machine = machine;
            systickFreq = systickFrequency;
            // These three references are initialized once in the pinned NVIC
            // constructor. Install the ordered set before the CPU is attached.
            interruptGate = InterruptField("irqs").GetValue(this);
            active = (Stack<int>)InterruptField("activeIRQs").GetValue(this);
            pending = new PendingInterrupts((SortedSet<int>)PendingField.GetValue(this));
            PendingField.SetValue(this, pending);
        }

        public new void Reset()
        {
            base.Reset();
            cachedReload = sampledValue = 0;
            systickEnabled = false;
        }

        uint IDoubleWordPeripheral.ReadDoubleWord(long offset) => ReadFast(offset);

        public new uint ReadDoubleWord(long offset) => ReadFast(offset);

        private uint ReadFast(long offset) => offset switch
        {
            SysTickReloadOffset => cachedReload,
            SysTickValueOffset => ReadSysTickValueFast(),
            InterruptControlStateOffset => ReadInterruptState(),
            _ => base.ReadDoubleWord(offset)
        };

        private uint ReadInterruptState()
        {
            var cpu = cachedCpu ??= CpuField?.GetValue(this) as TranslationCPU;
            if (cpu?.OnPossessedThread == true)
            {
                // Renode 1.17.1 guards these live collections with irqs.
                // Avoid sorting/scanning vectors only in idle thread mode.
                // Every pending, masked, active or debug read stays native.
                lock (interruptGate)
                    if (pending.Count == 0 && active.Count == 0 && !IRQ.IsSet && !MaskedInterruptPresent)
                        return ReturnToBase;
            }
            return base.ReadDoubleWord(InterruptControlStateOffset);
        }

        private uint ReadSysTickValueFast()
        {
            var cpu = cachedCpu ??= CpuField?.GetValue(this) as TranslationCPU;
            if (!systickEnabled || cachedReload == 0 || cpu == null || !cpu.OnPossessedThread)
                return base.ReadDoubleWord(SysTickValueOffset);

            // A wrap must agree with the real NVIC pending/active bits. A second
            // modulo clock anchored at a register write can wrap on the wrong
            // side of an interrupt and break unsigned firmware delay loops.
            if (sampledValue != 0 && sampledClock == machine.ClockSource.CurrentValue)
            {
                ulong ins = cpu.ExecutedInstructions;
                if (ins >= sampledInstructions)
                {
                    ulong cycles = (ins - sampledInstructions) * systickFreq /
                        (1000000UL * Math.Max(1u, cpu.PerformanceInMips));
                    if (cycles < sampledValue) return sampledValue - (uint)cycles;
                }
            }

            // The stock read synchronizes time. Record its post-sync clock and
            // instruction count together, including after WFI and debugger stops.
            sampledValue = base.ReadDoubleWord(SysTickValueOffset);
            sampledInstructions = cpu.ExecutedInstructions;
            sampledClock = machine.ClockSource.CurrentValue;
            return sampledValue;
        }

        void IDoubleWordPeripheral.WriteDoubleWord(long offset, uint value) => WriteFast(offset, value);

        public new void WriteDoubleWord(long offset, uint value) => WriteFast(offset, value);

        private void WriteFast(long offset, uint value)
        {
            if (offset is SysTickControlOffset or SysTickReloadOffset or SysTickValueOffset)
            {
                sampledValue = 0;
                var cpu = cachedCpu ??= CpuField?.GetValue(this) as TranslationCPU;
                if (cpu?.OnPossessedThread == true) cpu.SyncTime();
            }
            base.WriteDoubleWord(offset, value);
            if (offset == SysTickReloadOffset) cachedReload = value & SysTickReloadMask;
            if (offset == SysTickControlOffset) systickEnabled = (value & 1u) != 0u;
        }
    }
}
