using System;
using System.Collections;
using System.Reflection;
using Antmicro.Renode.Core;
using Antmicro.Renode.Peripherals.Bus;
using Range = Antmicro.Renode.Core.Range;

namespace Antmicro.Renode.Utilities;

// SystemBus checks overlap on every MMIO transaction. In Renode 1.17.1
// ContainsOverlappingRange allocates a LINQ predicate even for zero ranges.
// Keep the original collection, mutations, state masks and non-empty query.
internal sealed class BoardAddressRanges : MinimalRangesCollection, IReadOnlyMinimalRangesCollection
{
    bool IReadOnlyMinimalRangesCollection.ContainsOverlappingRange(Range range) =>
        Count != 0 && base.ContainsOverlappingRange(range);

    public static void Initialize(Machine machine)
    {
        // Install a collection factory before registration or loading the
        // platform. Reject an already configured bus rather than lose state.
        const BindingFlags flags = BindingFlags.NonPublic | BindingFlags.Instance;
        var field = typeof(SystemBus).GetField("lockedRangesCollectionByContext", flags)
            ?? throw new MissingFieldException(nameof(SystemBus), "lockedRangesCollectionByContext");
        var contexts = field.GetValue(machine.SystemBus);
        var type = contexts.GetType();
        object Read(string name) => type.GetField(name, flags)?.GetValue(contexts)
            ?? throw new MissingFieldException(type.Name, name);
        if (((IDictionary)Read("globalValue")).Count != 1 ||
            ((MinimalRangesCollection)Read("globalAllAccess")).Count != 0 ||
            ((IDictionary)Read("cpuLocalValues")).Count != 0)
            throw new InvalidOperationException("Board address ranges must be initialized on a new bus.");
        Func<MinimalRangesCollection> create = () => new BoardAddressRanges();
        field.SetValue(machine.SystemBus, Activator.CreateInstance(type, create));
    }
}
