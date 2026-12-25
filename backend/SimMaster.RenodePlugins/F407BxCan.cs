using System;
using System.Collections.Generic;
using Antmicro.Renode.Peripherals;
using Antmicro.Renode.Core.CAN;
using Antmicro.Renode.Peripherals.Bus;

namespace Antmicro.Renode.Peripherals.CAN
{
    // Keep the stock mailboxes, three-entry FIFOs, flags and IRQs. Compile filter
    // masks when configuration changes instead of allocating filters on every RX.
    public class F407BxCan : STMCAN, IDoubleWordPeripheral, ICAN, IPeripheral
    {
        private struct Rule
        {
            public uint Id, Mask, Index;
            public bool Short;
        }

        private readonly F407BxCan filterOwner;
        private readonly List<Rule>[] rules = { new List<Rule>(), new List<Rule>() };
        private readonly uint[] overflowCounts = new uint[2];
        private int filterVersion;
        private int compiledVersion = -1;

        public F407BxCan(F407BxCan master = null) : base(master) { filterOwner = master ?? this; }

        public uint GetOverflowCount(int fifo) => overflowCounts[fifo];

        public new event Action<int, byte[]> FrameReceived;

        public new void OnFrameReceived(CANMessageFrame frame)
        {
            // Stock wakeup/loopback behavior remains authoritative.
            if((base.ReadDoubleWord(0) & 2) != 0 || (base.ReadDoubleWord(0x1c) & (1u << 30)) != 0)
            {
                uint rf0Before = base.ReadDoubleWord(0x0c);
                uint rf1Before = base.ReadDoubleWord(0x10);
                base.OnFrameReceived(frame);
                if((rf0Before & 0x10) == 0 && (base.ReadDoubleWord(0x0c) & 0x10) != 0) overflowCounts[0]++;
                if((rf1Before & 0x10) == 0 && (base.ReadDoubleWord(0x10) & 0x10) != 0) overflowCounts[1]++;
                FrameReceived?.Invoke((int)CANMessage.GetRIRFromCANMessageFrame(frame), frame.Data);
                return;
            }
            if(compiledVersion != filterOwner.filterVersion) CompileFilters();
            uint rir = CANMessage.GetRIRFromCANMessageFrame(frame);
            // RM0090 16-bit layout STID[15:5], RTR[4], IDE[3], EXID[17:15].
            uint shortId = ((rir >> 16) & 0xffe0) | ((rir & 2) << 3) |
                ((rir & 4) << 1) | ((rir >> 18) & 7);
            for(int fifo = 0; fifo < 2; fifo++)
            {
                foreach(var rule in rules[fifo])
                {
                    if((((rule.Short ? shortId : rir) ^ rule.Id) & rule.Mask) != 0) continue;
                    long reg = fifo == 0 ? 0x0c : 0x10;
                    bool wasFull = (base.ReadDoubleWord(reg) & 3) >= 3;
                    var message = new CANMessage(frame) { RxFifo = (uint)fifo, FilterMatchIndex = rule.Index };
                    message.GenerateRDTRRegister();
                    ReceiveCANMessage(message);
                    if(wasFull && (base.ReadDoubleWord(reg) & 0x10) != 0) overflowCounts[fifo]++;
                    break;
                }
            }
            FrameReceived?.Invoke((int)rir, frame.Data);
        }

        private void CompileFilters()
        {
            for(int fifo = 0; fifo < 2; fifo++)
            {
                rules[fifo].Clear();
                foreach(var bank in FifoFiltersPrioritized[fifo])
                {
                    if(!bank.Active || bank.BelongsToMaster == IsSlave) continue;
                    bool shortScale = bank.Scale == FilterBankScale.FilterScale16Bit;
                    bool maskMode = bank.Mode == FilterBankMode.FilterModeIdMask;
                    int count = shortScale ? 4 : 2;
                    for(int i = 0; i < count; i += maskMode ? 2 : 1)
                    {
                        uint id = shortScale ? (bank.FR[i / 2] >> (16 * (i % 2))) & 0xffff : bank.FR[i];
                        int maskIndex = i + 1;
                        uint mask = maskMode ? (shortScale ?
                            (bank.FR[maskIndex / 2] >> (16 * (maskIndex % 2))) & 0xffff : bank.FR[maskIndex]) :
                            (shortScale ? 0xffffu : 0xfffffffeu);
                        rules[fifo].Add(new Rule { Id = id, Mask = mask, Short = shortScale,
                            Index = bank.FirstFilterNumber + (uint)(maskMode ? i / 2 : i) });
                    }
                }
            }
            compiledVersion = filterOwner.filterVersion;
        }

        public new void Reset()
        {
            base.Reset();
            overflowCounts[0] = 0;
            overflowCounts[1] = 0;
            if(filterOwner != null) filterOwner.filterVersion++;
            compiledVersion = -1;
        }

        public new void WriteDoubleWord(long offset, uint value)
        {
            if(offset == 0 && (value & 1) != 0)
            {
                value &= ~2u;
            }
            base.WriteDoubleWord(offset, value);
            if(offset >= 0x200) filterOwner.filterVersion++;
        }

        void IDoubleWordPeripheral.WriteDoubleWord(long offset, uint value) => WriteDoubleWord(offset, value);
    }
}
