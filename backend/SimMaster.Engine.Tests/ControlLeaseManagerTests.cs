using SimMaster.Engine.Services;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class ControlLeaseManagerTests
{
    [Fact]
    public void FirstClient_AutomaticallyAcquiresLease_SecondJoinsAsFollower()
    {
        var lease = new ControlLeaseManager();

        var first = lease.RegisterClient("web-1", "browser", "Chrome Tab 1");
        Assert.True(first.LeaseChanged);
        Assert.Equal("web-1", first.ActiveControllerClientId);
        Assert.Equal(1, first.LeaseEpoch);
        Assert.Equal(1, first.ConnectedClientsCount);

        var firstState = lease.GetStateForClient("web-1");
        Assert.True(firstState.IsSelfActiveController);
        Assert.Equal("browser", firstState.ActiveControllerKind);
        Assert.Equal("Chrome Tab 1", firstState.ActiveControllerLabel);

        var second = lease.RegisterClient("elec-1", "electron", "Electron Desktop");
        Assert.True(second.LeaseChanged);
        Assert.Equal("web-1", second.ActiveControllerClientId);
        Assert.Equal(1, second.LeaseEpoch);
        Assert.Equal(2, second.ConnectedClientsCount);

        var secondState = lease.GetStateForClient("elec-1");
        Assert.False(secondState.IsSelfActiveController);
        Assert.Equal("web-1", secondState.ActiveControllerClientId);
        Assert.Equal(2, secondState.ConnectedClientsCount);
        Assert.True(lease.IsActiveController("web-1"));
        Assert.False(lease.IsActiveController("elec-1"));
    }

    [Fact]
    public void Takeover_AtomicallyTransfersLease_AndIncrementsEpoch()
    {
        var lease = new ControlLeaseManager();
        lease.RegisterClient("browser-a", "browser", "Browser A");
        lease.RegisterClient("electron-b", "electron", "Desktop B");

        var res = lease.Takeover("electron-b", "desktop-hot-switch");
        Assert.True(res.Succeeded);
        Assert.Null(res.Error);
        Assert.Equal("browser-a", res.PreviousControllerClientId);
        Assert.Equal("electron-b", res.ActiveControllerClientId);
        Assert.Equal(2, res.LeaseEpoch);

        Assert.False(lease.IsActiveController("browser-a"));
        Assert.True(lease.IsActiveController("electron-b"));

        var stateA = lease.GetStateForClient("browser-a");
        var stateB = lease.GetStateForClient("electron-b");
        Assert.False(stateA.IsSelfActiveController);
        Assert.True(stateB.IsSelfActiveController);
        Assert.Equal("electron", stateA.ActiveControllerKind);
        Assert.Equal(2, stateA.LeaseEpoch);
        Assert.Equal(2, stateB.LeaseEpoch);
    }

    [Fact]
    public void ControllerOwnershipFollowsTheLiveSocketThroughReconnectAndTakeover()
    {
        var lease = new ControlLeaseManager();
        Assert.True(lease.TryRegisterClient("driver", "electron", null, "first", out _));
        Assert.True(lease.OwnsControllerConnection("driver", "first"));
        var grant = lease.CaptureController("driver", "first")!;

        Assert.True(lease.TryRegisterClient("driver", "electron", null, "second", out _, replaceExistingOwner: true));
        Assert.True(grant.Revoked.IsCancellationRequested);
        Assert.False(lease.OwnsControllerConnection("driver", "first"));
        Assert.True(lease.OwnsControllerConnection("driver", "second"));

        Assert.True(lease.TryRegisterClient("viewer", "browser", null, "third", out _));
        Assert.False(lease.OwnsControllerConnection("viewer", "third"));
        Assert.True(lease.Takeover("viewer", "handoff", "third").Succeeded);
        Assert.False(lease.OwnsControllerConnection("driver", "second"));
        Assert.True(lease.OwnsControllerConnection("viewer", "third"));
    }

    [Fact]
    public void Takeover_RejectsUnknownClient()
    {
        var lease = new ControlLeaseManager();
        lease.RegisterClient("client-1", "browser", "Tab 1");

        var res = lease.Takeover("ghost-99");
        Assert.False(res.Succeeded);
        Assert.NotNull(res.Error);
        Assert.Equal("client-1", lease.ActiveControllerClientId);
        Assert.Equal(1, lease.LeaseEpoch);
    }

    [Fact]
    public void ActiveControllerDisconnect_HandsOverToNextClient_OrBecomesNull()
    {
        var lease = new ControlLeaseManager();
        lease.RegisterClient("c1", "browser", "C1");
        lease.RegisterClient("c2", "electron", "C2");
        lease.RegisterClient("c3", "browser", "C3");

        var d1 = lease.UnregisterClient("c1");
        Assert.True(d1.LeaseChanged);
        Assert.Equal("c2", d1.ActiveControllerClientId);
        Assert.Equal(2, d1.LeaseEpoch);
        Assert.Equal(2, d1.ConnectedClientsCount);

        var d2 = lease.UnregisterClient("c2");
        Assert.True(d2.LeaseChanged);
        Assert.Equal("c3", d2.ActiveControllerClientId);
        Assert.Equal(3, d2.LeaseEpoch);
        Assert.Equal(1, d2.ConnectedClientsCount);

        var d3 = lease.UnregisterClient("c3");
        Assert.True(d3.LeaseChanged);
        Assert.Null(d3.ActiveControllerClientId);
        Assert.Equal(4, d3.LeaseEpoch);
        Assert.Equal(0, d3.ConnectedClientsCount);

        var emptyState = lease.GetStateForClient("c3");
        Assert.Null(emptyState.ActiveControllerClientId);
        Assert.False(emptyState.IsSelfActiveController);
        Assert.Equal(0, emptyState.ConnectedClientsCount);
    }
}
