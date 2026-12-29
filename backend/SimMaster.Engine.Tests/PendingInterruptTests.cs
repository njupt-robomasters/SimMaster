using Antmicro.Renode.Peripherals.IRQControllers;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class PendingInterruptTests
{
    [Fact]
    public void RepeatedPriorityScansRetainOrderingThroughRemovalResetAndNestedReads()
    {
        var expected = new SortedSet<int>(Comparer<int>.Create((a, b) => b.CompareTo(a))) { 15 };
        ISet<int> pending = new PendingInterrupts(expected);
        using (var outer = pending.GetEnumerator())
        {
            Assert.True(outer.MoveNext());
            Assert.Equal(15, outer.Current);
            Assert.Equal(new[] { 15 }, Enumerate(pending));
            Assert.False(outer.MoveNext());
        }

        var random = new Random(407);
        for (int i = 0; i < 500; i++)
        {
            if (i % 11 == 0)
            {
                pending.Clear();
                expected.Clear();
            }
            else if (i % 3 == 0)
            {
                var vector = expected.Min;
                Assert.Equal(expected.Remove(vector), pending.Remove(vector));
            }
            else
            {
                var vector = random.Next(2, 100);
                Assert.Equal(expected.Add(vector), pending.Add(vector));
            }
            Assert.Equal(expected.ToArray(), Enumerate(pending));
            Assert.Equal(expected.ToArray(), Enumerate(pending));
        }
    }

    private static int[] Enumerate(ISet<int> set)
    {
        var values = new List<int>();
        foreach (var vector in set) values.Add(vector);
        return values.ToArray();
    }
}
