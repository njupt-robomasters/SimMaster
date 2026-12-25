using System.Collections.Generic;
using Antmicro.Renode.Core;
using Antmicro.Renode.Peripherals.Bus;

namespace Antmicro.Renode.Peripherals.Miscellaneous
{
    public class Stm32H7PwrStub : IDoubleWordPeripheral, IKnownSize
    {
        private readonly Dictionary<long, uint> regs = new Dictionary<long, uint>();
        public long Size => 0x400;

        public Stm32H7PwrStub() { Reset(); }

        public void Reset()
        {
            regs.Clear();
            regs[0x00] = 0xF000C100u; // CR1 (DBP=1)
            regs[0x04] = 0x00006000u; // CSR1 (ACTVOSRDY=1)
            regs[0x0C] = 0x04000006u; // CR3 (USB33RDY=1, LDOEN=1, SCUEN=1)
            regs[0x18] = 0x00002000u; // SRDCR/D3CR (VOSRDY=1)
        }

        public uint ReadDoubleWord(long offset)
        {
            if (offset == 0x04) return (regs.TryGetValue(offset, out var v4) ? v4 : 0u) | 0x00006000u;
            if (offset == 0x0C) return (regs.TryGetValue(offset, out var vC) ? vC : 0u) | 0x04000000u;
            if (offset == 0x18) return (regs.TryGetValue(offset, out var v18) ? v18 : 0u) | 0x00002000u;
            return regs.TryGetValue(offset, out var v) ? v : 0u;
        }

        public void WriteDoubleWord(long offset, uint value) => regs[offset] = value;
    }
}
