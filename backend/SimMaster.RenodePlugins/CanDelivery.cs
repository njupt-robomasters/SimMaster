using System;
using System.Collections.Generic;
using Antmicro.Renode.Core.CAN;
using Antmicro.Renode.Peripherals.CAN;

namespace Antmicro.Renode.Utilities
{
    public sealed class CanArrival
    {
        public CANMessageFrame Frame;
        public long AtUs;
    }

    // Delay a group until its final wire arrival. No delivery precedes wire completion.
    // A port-wide cap of three also caps each of its two hardware FIFOs at three.
    public static class CanDelivery
    {
        public static void Plan(List<CanArrival> arrivals, int stepUs, bool batch,
                                Action<long, int, int> schedule)
        {
            for(int first = 0; first < arrivals.Count;)
            {
                int end = first + 1;
                long window = arrivals[first].AtUs / stepUs;
                while(batch && end < arrivals.Count && end - first < 3
                      && arrivals[end].AtUs / stepUs == window) end++;
                schedule(arrivals[end - 1].AtUs, first, end - first);
                first = end;
            }
        }
    }
}
