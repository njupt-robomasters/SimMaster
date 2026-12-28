// Clean RM0468 STM32H7 USART peripheral for Renode with full DMA + IDLE line detection.
// Renode's built-in STM32F7_USART omits CR1.IDLEIE / ISR.IDLE / ICR.IDLECF, breaking HAL_UARTEx_ReceiveToIdle_DMA.
// Reusable across all MC02 UARTs (USART1, UART5, UART7, USART10) and any STM32H7/F7 bare-metal or RTOS .bin.
using System;
using System.Collections.Generic;
using Antmicro.Renode.Core;
using Antmicro.Renode.Peripherals.Bus;
using Antmicro.Renode.Time;

namespace Antmicro.Renode.Peripherals.UART
{
    public class Stm32H7Usart : IDoubleWordPeripheral, IWordPeripheral, IBytePeripheral, IUART, IKnownSize
    {
        private readonly IMachine machine;
        private readonly ulong clockFrequency;
        private readonly Queue<byte> rxQueue = new Queue<byte>();
        private readonly object sync = new object();

        private static readonly uint[] Prescalers = { 1, 2, 4, 6, 8, 10, 12, 16, 32, 64, 128, 256 };
        private static readonly uint[] StopHalfBits = { 2, 1, 4, 3 };
        private uint cr1, cr2, cr3, brr, gtpr, rtor, presc;
        private bool idleFlag;
        private bool rxneFlag;
        private int idleGeneration;

        public GPIO IRQ { get; } = new GPIO();
        public GPIO ReceiveDmaRequest { get; } = new GPIO();
        public GPIO TransmitDmaRequest { get; } = new GPIO();

        public event Action<byte> CharReceived;
        public long Size => 0x400;
        private uint Divider
        {
            get
            {
                uint div = brr & 0xffff;
                if ((cr1 & (1u << 15)) != 0)
                    div = ((div & ~15u) >> 1) | (div & 7);
                return div * (presc < Prescalers.Length ? Prescalers[presc] : 1);
            }
        }

        public uint BaudRate => Divider == 0 ? 115200u : (uint)Math.Max(1UL, clockFrequency / Divider);

        private ulong FrameNanoseconds()
        {
            uint word = (cr1 & (1u << 28)) != 0 ? 7u : (cr1 & (1u << 12)) != 0 ? 9u : 8u;
            uint halfBits = 2 * (1 + word) + StopHalfBits[(cr2 >> 12) & 3];
            uint div = Divider;
            ulong frequency = div == 0 ? 115200UL : clockFrequency;
            return (500000000UL * halfBits * Math.Max(1u, div) + frequency - 1) / frequency;
        }
        public Bits StopBits => Bits.One;
        public Parity ParityBit => Parity.None;

        public Stm32H7Usart(IMachine machine, ulong frequency = 130000000)
        {
            this.machine = machine;
            this.clockFrequency = frequency;
            Reset();
        }

        public void Reset()
        {
            lock (sync)
            {
                cr1 = cr2 = cr3 = brr = gtpr = rtor = presc = 0;
                rxQueue.Clear();
                idleFlag = false;
                rxneFlag = false;
                idleGeneration++;
            }
            IRQ.Unset();
            ReceiveDmaRequest.Unset();
            TransmitDmaRequest.Unset();
        }

        private void UpdateInterrupt()
        {
            bool ue = (cr1 & (1u << 0)) != 0u;
            bool idleIrq = idleFlag && ((cr1 & (1u << 4)) != 0u);  // IDLE & IDLEIE
            bool rxneIrq = rxneFlag && ((cr1 & (1u << 5)) != 0u) && ((cr3 & (1u << 6)) == 0u); // RXNE & RXNEIE (non-DMA)
            bool txeIrq = ((cr1 & (1u << 7)) != 0u) && ((cr3 & (1u << 7)) == 0u);
            bool tcIrq = ((cr1 & (1u << 6)) != 0u);
            IRQ.Set(ue && (idleIrq || rxneIrq || txeIrq || tcIrq));
        }

        public void WriteChar(byte value)
        {
            int gen;
            bool dmar;
            lock (sync)
            {
                if ((cr1 & 0x5u) != 0x5u) return; // Require UE (bit 0) and RE (bit 2)
                rxQueue.Enqueue(value);
                rxneFlag = true;
                dmar = (cr3 & (1u << 6)) != 0u;
                gen = ++idleGeneration;
            }

            if (dmar)
            {
                ReceiveDmaRequest.Blink();
            }
            UpdateInterrupt();

            // IDLE follows one quiet frame at the configured line rate.
            machine.ScheduleAction(TimeInterval.FromNanoseconds(FrameNanoseconds()), _ =>
            {
                lock (sync)
                {
                    if (idleGeneration != gen) return;
                    idleFlag = true;
                }
                UpdateInterrupt();
            }, name: "Stm32H7UsartIdle");
        }

        public byte ReadByte(long offset) => (byte)(ReadDoubleWord(offset) & 0xFFu);
        public void WriteByte(long offset, byte value) => WriteDoubleWord(offset, value);
        public ushort ReadWord(long offset) => (ushort)(ReadDoubleWord(offset) & 0xFFFFu);
        public void WriteWord(long offset, ushort value) => WriteDoubleWord(offset, value);

        public uint ReadDoubleWord(long offset)
        {
            switch (offset)
            {
                case 0x00: return cr1;
                case 0x04: return cr2;
                case 0x08: return cr3;
                case 0x0C: return brr;
                case 0x10: return gtpr;
                case 0x14: return rtor;
                case 0x2C: return presc;
                case 0x1C: // ISR
                    lock (sync)
                    {
                        uint isr = (1u << 6) | (1u << 7); // TC=1, TXE/TXFNF=1
                        if (idleFlag) isr |= (1u << 4);   // IDLE
                        if (rxneFlag) isr |= (1u << 5);   // RXNE/RXFNE
                        bool ue = (cr1 & (1u << 0)) != 0u;
                        if (ue && (cr1 & (1u << 3)) != 0u) isr |= (1u << 21); // TEACK
                        if (ue && (cr1 & (1u << 2)) != 0u) isr |= (1u << 22); // REACK
                        return isr;
                    }
                case 0x24: // RDR
                    uint b = 0u;
                    lock (sync)
                    {
                        if (rxQueue.Count > 0) b = rxQueue.Dequeue();
                        rxneFlag = rxQueue.Count > 0;
                    }
                    UpdateInterrupt();
                    return b;
                default:
                    return 0u;
            }
        }

        public void WriteDoubleWord(long offset, uint value)
        {
            switch (offset)
            {
                case 0x00:
                    cr1 = value;
                    UpdateInterrupt();
                    break;
                case 0x04: cr2 = value; break;
                case 0x08:
                {
                    bool prevDmat = (cr3 & (1u << 7)) != 0u;
                    bool nowDmat = (value & (1u << 7)) != 0u;
                    cr3 = value;
                    if (!prevDmat && nowDmat)
                    {
                        // Drain TX DMA stream if enabled
                        for (int i = 0; i < 512; i++) TransmitDmaRequest.Blink();
                    }
                    UpdateInterrupt();
                    break;
                }
                case 0x0C: brr = value; break;
                case 0x10: gtpr = value; break;
                case 0x14: rtor = value; break;
                case 0x2C: presc = value & 15; break;
                case 0x18: // RQR
                    if ((value & (1u << 3)) != 0u) // RXFRQ
                    {
                        lock (sync) { rxQueue.Clear(); rxneFlag = false; }
                        UpdateInterrupt();
                    }
                    break;
                case 0x20: // ICR (W1C)
                    if ((value & (1u << 4)) != 0u) // IDLECF
                    {
                        lock (sync) { idleFlag = false; }
                        UpdateInterrupt();
                    }
                    break;
                case 0x28: // TDR
                    CharReceived?.Invoke((byte)(value & 0xFFu));
                    break;
            }
        }
    }
}
