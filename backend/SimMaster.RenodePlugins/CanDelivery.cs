using System;
using System.Collections.Generic;
using Antmicro.Renode.Core.CAN;
using Antmicro.Renode.Peripherals.CAN;
using Antmicro.Renode.Time;

namespace Antmicro.Renode.Utilities;

internal readonly record struct CanArrival(CANMessageFrame Frame, long AtUs);

internal static class CanDelivery
{
    // A port-wide cap of three also caps each hardware FIFO at three. Deliver
    // at the last wire arrival in this group, never across a quantum boundary.
    public static void Schedule(BoardClock board, ICAN device, List<CanArrival> arrivals, long now)
    {
        long origin = Math.Max(now, board.Now);
        for (int first = 0; first < arrivals.Count;)
        {
            int end = first + 1;
            long window = arrivals[first].AtUs / 1000;
            while (end < arrivals.Count && end - first < 3 && arrivals[end].AtUs / 1000 == window) end++;
            int count = end - first;
            var delay = TimeInterval.FromMicroseconds((ulong)Math.Max(0, arrivals[end - 1].AtUs - origin));
            // A callback can outlive this quantum. Retain only its immutable
            // frames, never the reusable list or a copy of the entire range.
            ScheduleBatch(board, device, delay, count, arrivals[first].Frame,
                count >= 2 ? arrivals[first + 1].Frame : default,
                count == 3 ? arrivals[first + 2].Frame : default);
            first = end;
        }
    }

    private static void ScheduleBatch(BoardClock board, ICAN device, TimeInterval delay, int count,
        CANMessageFrame a, CANMessageFrame b, CANMessageFrame c)
    {
        int epoch = board.Epoch;
        board.Machine.ScheduleAction(delay, _ =>
        {
            if (board.Offline || board.Epoch != epoch || board.Stopped) return;
            var bx = device as F407BxCan;
            uint before = bx == null ? 0 : bx.GetOverflowCount(0) + bx.GetOverflowCount(1);
            device.OnFrameReceived(a);
            if (count >= 2) device.OnFrameReceived(b);
            if (count == 3) device.OnFrameReceived(c);
            if (bx != null) board.Overflows += bx.GetOverflowCount(0) + bx.GetOverflowCount(1) - before;
        });
    }
}
