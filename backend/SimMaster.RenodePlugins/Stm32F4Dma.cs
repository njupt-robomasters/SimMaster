// Clean RM0090-accurate STM32F4 DMA1/DMA2 controller for Renode.
// Fixes Renode stock STM32DMA bug where toggling CR.EN (0->1) in HAL_UARTEx_ReceiveToIdle_DMA
// failed to reload the memory pointer from M0AR, causing subsequent frames to land at wrong offsets.
using System.Collections.Generic;
using System.Collections.ObjectModel;
using Antmicro.Renode.Core;
using Antmicro.Renode.Peripherals.Bus;
using Antmicro.Renode.Peripherals.UART;

namespace Antmicro.Renode.Peripherals.DMA
{
    public class Stm32F4Dma : IDoubleWordPeripheral, IGPIOReceiver, INumberedGPIOOutput, IKnownSize
    {
        private sealed class StreamState
        {
            public uint Cr;
            public uint Ndtr;
            public uint InitialNdtr;
            public uint Par;
            public uint M0ar;
            public uint M1ar;
            public uint Fcr = 0x21u;
            public uint CurPeriph;
            public uint CurMem;
        }

        // LISR/HISR bit positions per stream within each 4-stream group (0..3 -> 0, 6, 16, 22)
        private static readonly int[] FlagShift = { 0, 6, 16, 22 };

        private readonly IMachine machine;
        private readonly StreamState[] streams = new StreamState[8];
        private uint lisr;
        private uint hisr;

        public IReadOnlyDictionary<int, IGPIO> Connections { get; }
        public long Size => 0x400;

        public Stm32F4Dma(IMachine machine)
        {
            this.machine = machine;
            var conns = new Dictionary<int, IGPIO>();
            for (int i = 0; i < 8; i++)
            {
                streams[i] = new StreamState();
                conns[i] = new GPIO();
            }
            Connections = new ReadOnlyDictionary<int, IGPIO>(conns);
        }

        public void Reset()
        {
            lisr = 0;
            hisr = 0;
            for (int i = 0; i < 8; i++)
            {
                streams[i] = new StreamState();
                Connections[i].Unset();
            }
        }

        private void SetFlag(int idx, uint maskBit)
        {
            uint bit = maskBit << FlagShift[idx & 3];
            if (idx < 4) lisr |= bit; else hisr |= bit;
            UpdateIrq(idx);
        }

        private void UpdateIrq(int idx)
        {
            var s = streams[idx];
            uint flags = ((idx < 4 ? lisr : hisr) >> FlagShift[idx & 3]) & 0x3Fu;
            bool ht = ((flags & (1u << 4)) != 0) && ((s.Cr & (1u << 3)) != 0); // HTIF & HTIE
            bool tc = ((flags & (1u << 5)) != 0) && ((s.Cr & (1u << 4)) != 0); // TCIF & TCIE
            bool te = ((flags & (1u << 3)) != 0) && ((s.Cr & (1u << 2)) != 0); // TEIF & TEIE
            Connections[idx].Set(ht || tc || te);
        }

        private static uint ElemBytes(uint sizeBits) => sizeBits == 2u ? 4u : (sizeBits == 1u ? 2u : 1u);

        private uint ReadElem(uint addr, uint sizeBits)
        {
            if (sizeBits == 2u) return machine.SystemBus.ReadDoubleWord(addr);
            if (sizeBits == 1u) return machine.SystemBus.ReadWord(addr);
            return machine.SystemBus.ReadByte(addr);
        }

        private void WriteElem(uint addr, uint sizeBits, uint val)
        {
            if (sizeBits == 2u) machine.SystemBus.WriteDoubleWord(addr, val);
            else if (sizeBits == 1u) machine.SystemBus.WriteWord(addr, (ushort)val);
            else machine.SystemBus.WriteByte(addr, (byte)val);
        }

        private void StepTransfer(int idx, STM32_UART transmitter = null)
        {
            var s = streams[idx];
            if ((s.Cr & 1u) == 0u || s.Ndtr == 0u) return;

            uint dir = (s.Cr >> 6) & 3u;     // 0=P2M, 1=M2P, 2=M2M
            bool pinc = (s.Cr & (1u << 9)) != 0u;
            bool minc = (s.Cr & (1u << 10)) != 0u;
            uint psize = (s.Cr >> 11) & 3u;
            uint msize = (s.Cr >> 13) & 3u;
            bool circ = (s.Cr & (1u << 8)) != 0u;

            if (dir == 0u) // Peripheral -> Memory
            {
                uint v = ReadElem(s.CurPeriph, psize);
                WriteElem(s.CurMem, msize, v);
            }
            else // Memory -> Peripheral or Memory -> Memory
            {
                uint v = ReadElem(s.CurMem, msize);
                if (transmitter != null)
                {
                    // Write DR directly. Byte translation would read it first
                    // and consume an unrelated RX character.
                    transmitter.WriteDoubleWord(4, (byte)v);
                }
                else WriteElem(s.CurPeriph, psize, v);
            }

            if (pinc) s.CurPeriph += ElemBytes(psize);
            if (minc) s.CurMem += ElemBytes(msize);
            s.Ndtr--;

            if (s.InitialNdtr >= 2u && s.Ndtr == s.InitialNdtr / 2u)
            {
                SetFlag(idx, 1u << 4); // HTIF
            }

            if (s.Ndtr == 0u)
            {
                SetFlag(idx, 1u << 5); // TCIF
                if (circ)
                {
                    s.Ndtr = s.InitialNdtr;
                    s.CurPeriph = s.Par;
                    s.CurMem = s.M0ar;
                }
                else
                {
                    s.Cr &= ~1u; // Clear EN
                }
            }
        }

        public void OnGPIO(int number, bool value)
        {
            if (!value || number < 0 || number >= 8) return;
            StepTransfer(number);
        }

        public uint ReadDoubleWord(long offset)
        {
            switch (offset)
            {
                case 0x00: return lisr;
                case 0x04: return hisr;
                case 0x08:
                case 0x0C: return 0u;
            }
            if (offset >= 0x10 && offset < 0xD0)
            {
                int idx = (int)((offset - 0x10) / 0x18);
                long reg = (offset - 0x10) % 0x18;
                var s = streams[idx];
                switch (reg)
                {
                    case 0x00: return s.Cr;
                    case 0x04: return s.Ndtr;
                    case 0x08: return s.Par;
                    case 0x0C: return s.M0ar;
                    case 0x10: return s.M1ar;
                    case 0x14: return s.Fcr;
                }
            }
            return 0u;
        }

        public void WriteDoubleWord(long offset, uint value)
        {
            if (offset == 0x08) // LIFCR
            {
                lisr &= ~value;
                for (int i = 0; i < 4; i++) UpdateIrq(i);
                return;
            }
            if (offset == 0x0C) // HIFCR
            {
                hisr &= ~value;
                for (int i = 4; i < 8; i++) UpdateIrq(i);
                return;
            }
            if (offset >= 0x10 && offset < 0xD0)
            {
                int idx = (int)((offset - 0x10) / 0x18);
                long reg = (offset - 0x10) % 0x18;
                var s = streams[idx];
                switch (reg)
                {
                    case 0x00:
                    {
                        bool wasEn = (s.Cr & 1u) != 0u;
                        bool nowEn = (value & 1u) != 0u;
                        s.Cr = value;
                        if (!wasEn && nowEn)
                        {
                            // Hardware spec (RM0090): reload pointers and count on every 0->1 EN edge
                            s.CurPeriph = s.Par;
                            s.CurMem = s.M0ar;
                            s.InitialNdtr = s.Ndtr;
                            // The stock F4 UART exposes RX DMA only and reports TXE
                            // continuously. Drain normal TX into the paced serial link.
                            uint direction = (s.Cr >> 6) & 3u;
                            if (direction == 1u && (s.Cr & (1u << 8)) == 0 &&
                                machine.SystemBus.WhatIsAt(s.Par)?.Peripheral is STM32_UART transmitter)
                            {
                                while (s.Ndtr > 0u) StepTransfer(idx, transmitter);
                            }
                            else if (direction == 2u)
                            {
                                while ((s.Cr & 1u) != 0u && s.Ndtr > 0u) StepTransfer(idx);
                            }
                        }
                        UpdateIrq(idx);
                        break;
                    }
                    case 0x04:
                        s.Ndtr = value & 0xFFFFu;
                        break;
                    case 0x08:
                        s.Par = value;
                        break;
                    case 0x0C:
                        s.M0ar = value;
                        break;
                    case 0x10:
                        s.M1ar = value;
                        break;
                    case 0x14:
                        s.Fcr = value;
                        break;
                }
            }
        }
    }
}
