using System;
using System.Collections;
using System.Collections.Generic;

namespace Antmicro.Renode.Peripherals.IRQControllers;

// NVIC.FindPendingInterrupt enumerates this ISet under its own irqs lock,
// even for an empty set. SortedSet's boxed enumerator allocates a traversal
// stack for a single interrupt. Keep the tree and its exact ordering for all
// operations, and reuse a cursor for this very common one-element scan.
internal sealed class PendingInterrupts(SortedSet<int> initial)
    : SortedSet<int>(initial, initial.Comparer), IEnumerable<int>
{
    private readonly SingleCursor cursor = new();

    IEnumerator<int> IEnumerable<int>.GetEnumerator()
    {
        if (Count == 0) return ((IEnumerable<int>)Array.Empty<int>()).GetEnumerator();
        if (Count == 1 && !cursor.InUse) return cursor.Begin(Min);
        return base.GetEnumerator();
    }

    private sealed class SingleCursor : IEnumerator<int>
    {
        public bool InUse { get; private set; }
        private bool remaining;
        public int Current { get; private set; }
        object IEnumerator.Current => Current;

        public SingleCursor Begin(int value)
        {
            InUse = remaining = true;
            Current = value;
            return this;
        }

        public bool MoveNext()
        {
            bool result = remaining;
            remaining = false;
            return result;
        }

        public void Dispose() => InUse = false;
        public void Reset() => throw new NotSupportedException();
    }
}
