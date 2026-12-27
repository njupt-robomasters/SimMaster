using SimMaster.Core;
using System;
using System.Threading;
using Antmicro.Renode.Core;
using Antmicro.Renode.Peripherals.CPU;
using Antmicro.Renode.Peripherals.MTD;
using Antmicro.Renode.Peripherals.Sensors;
using Antmicro.Renode.Time;
using SimMaster.Mcu;

namespace Antmicro.Renode.Utilities;

internal sealed class BoardClock
{
    private readonly object gate = new();
    private bool held, waiting;
    private bool clockRunning = true;
    private long boundaryUs;
    public readonly IMachine Machine;
    public readonly CortexM Cpu;
    public readonly Bmi088SpiSensor Sensor;
    public readonly BoardFlash Flash;
    public readonly BoardProfile Profile;
    public int Epoch { get; private set; }
    private long offsetNs;
    public long ResumeUs { get; private set; }
    public bool Offline { get; private set; }
    public uint Overflows;
    public long NowNs => offsetNs + (long)Machine.ElapsedVirtualTime.TimeElapsed.TotalNanoseconds;
    public long Now => NowNs / 1000;
    public bool Stopped => Cpu.ExecutionMode == ExecutionMode.SingleStep || Cpu.IsPaused
        || Cpu.IsHalted || Cpu.HaltedByDebugger;
    private bool StepRequested => Cpu.ExecutionMode == ExecutionMode.SingleStep
        && Cpu.TimeHandle.DeferredEnabled && !Cpu.IsPaused;
    // Offline is latched for CAN/CDC at the last simulation boundary. A debugger
    // polling synchronously after resume must see the current hold and CPU state.
    public bool DebugHalted
    {
        get { lock (gate) return held || Stopped; }
    }

    public BoardClock(IMachine machine, BoardProfile profile, string directory, string firmware)
    {
        Machine = machine;
        Profile = profile;
        Cpu = (CortexM)machine["sysbus.cpu"];
        Sensor = (Bmi088SpiSensor)machine[profile.SensorPath];
        Flash = new BoardFlash(machine, profile, directory, firmware);
        Boot(Flash.VectorAddress);
        // Release a stopped CPU's unused local time grant without advancing its
        // board, so parallel machines continue while a debugger owns this one.
        Cpu.Halted += _ =>
        {
            if (!Cpu.DebuggerConnected || !Cpu.IsPaused) return;
            Cpu.TimeHandle.DeferredEnabled = false;
            machine.LocalTimeSource.ReportHandleActive();
        };
        machine.LocalTimeSource.SinksReportedHook += () =>
        {
            var handle = Cpu.TimeHandle;
            if (handle.IsReadyForNewTimeGrant || handle.SinkSideActive || !Stopped) return;
            // Renode requests a time grant before its stepping thread wakes.
            // Clearing Enabled in that gap also clears DeferredEnabled and
            // strands GDB waiting for the instruction to complete.
            if (Cpu.DebuggerConnected && StepRequested) return;
            handle.Enabled = false;
            machine.LocalTimeSource.ReportHandleActive();
        };
    }

    private void Boot(uint vectorAddress)
    {
        var bus = Machine.SystemBus;
        bus.WriteDoubleWord(Profile.DebugIdAddress, Profile.DebugId);
        bus.WriteWord(Profile.FlashSizeAddress, checked((ushort)(Profile.Flash.Size / 1024)));
        for (int i = 0; i < Profile.Uid.Length; i++)
            bus.WriteDoubleWord(Profile.UidAddress + (uint)i * 4, Profile.Uid[i]);
        Cpu.VectorTableOffset = vectorAddress;
        Cpu.SP = bus.ReadDoubleWord(vectorAddress);
        Cpu.PC = bus.ReadDoubleWord(vectorAddress + 4) & ~1u;
    }

    public void Boundary(long now, bool waitingForHost)
    {
        lock (gate)
        {
            boundaryUs = now;
            waiting = waitingForHost;
            Update();
            Monitor.PulseAll(gate);
        }
    }

    private void Update()
    {
        bool offline = held || (boundaryUs > 0 && Stopped);
        if (offline != Offline)
        {
            Offline = offline;
            Epoch++;
            if (!offline) ResumeUs = boundaryUs;
        }
        if (offline || ResumeUs == boundaryUs)
            offsetNs = boundaryUs * 1000 - (long)Machine.LocalTimeSource.ElapsedVirtualTime.TotalNanoseconds;
        bool run = !offline || (!held && StepRequested);
        if (Machine.LocalTimeSource is SlaveTimeSource local)
        {
            if (run) Cpu.TimeHandle.Enabled = true;
            local.TimeHandle.Enabled = run;
            return;
        }

        // In a single-board session the master keeps serving the host during
        // SWD halt. Freeze the CPU and its peripherals together at the boundary.
        if (run != clockRunning)
        {
            if (run) Machine.LocalTimeSource.TimePassed += Machine.HandleTimeProgress;
            else Machine.LocalTimeSource.TimePassed -= Machine.HandleTimeProgress;
            clockRunning = run;
        }
        Cpu.TimeHandle.Enabled = run;
    }

    public void Halt()
    {
        lock (gate)
        {
            held = true;
            if (waiting) Update();
            while (!Offline)
                if (!Monitor.Wait(gate, 3000)) throw new TimeoutException("Waiting for board boundary.");
        }
    }

    public void Resume()
    {
        lock (gate)
        {
            if (!held && !Stopped) return;
            Cpu.ExecutionMode = ExecutionMode.Continuous;
            Cpu.HaltedByDebugger = false;
            Cpu.IsHalted = false;
            Cpu.Resume();
            held = false;
            if (waiting) Update();
        }
    }

    public void ReleaseDebugHold()
    {
        lock (gate)
        {
            // The GDB stub owns ExecutionMode, PC and breakpoints from here.
            held = false;
            if (waiting) Update();
        }
    }

    public void Reset(byte[] elf, bool run, Func<bool> connected = null, BoardAction action = BoardAction.Restart)
    {
        lock (gate)
        {
            bool wasRunning = !held && !Stopped;
            try
            {
                Halt();
                if (elf != null) Flash.Program(elf, ResetCore, connected);
                else if (action == BoardAction.Restart) ResetCore(Flash.VectorAddress);
                else Flash.Reload(action, ResetCore);
            }
            catch (Exception failure) when (failure is not AggregateException)
            {
                if (wasRunning) Resume();
                throw;
            }
            if (run) Resume();
        }
    }

    private void ResetCore(uint vectorAddress)
    {
        Machine.Reset();
        Boot(vectorAddress);
        Epoch++;
    }
}
