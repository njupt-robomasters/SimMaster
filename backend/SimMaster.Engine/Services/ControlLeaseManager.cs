using SimMaster.Engine.Protocol;

namespace SimMaster.Engine.Services;

public sealed record ConnectedClientInfo(
    string ClientId,
    string ClientKind,
    string ClientLabel,
    DateTimeOffset ConnectedAtUtc);

public sealed record LeaseChangeResult(
    bool LeaseChanged,
    long LeaseEpoch,
    string? PreviousControllerClientId,
    string? ActiveControllerClientId,
    int ConnectedClientsCount);

/// <summary>A capability for one controller socket during exactly one lease epoch.</summary>
internal sealed record ControllerGrant(string ClientId, string ConnectionToken, long Epoch, CancellationToken Revoked);

public sealed record TakeoverResult(
    bool Succeeded,
    string? Error,
    long LeaseEpoch,
    string? PreviousControllerClientId,
    string? ActiveControllerClientId);

/// <summary>
/// Manages the single active controller lease across all connected browser and Electron clients.
/// First connected client automatically acquires control; subsequent clients join as read-only
/// followers and may atomically take over control without interrupting running subsystems.
/// </summary>
public sealed class ControlLeaseManager
{
    private readonly object _gate = new();
    private readonly List<ConnectedClientInfo> _clients = [];
    private readonly Dictionary<string, string> _clientOwnerTokens = new(StringComparer.Ordinal);
    private readonly HashSet<string> _scopeSubscribers = new(StringComparer.Ordinal);
    private string? _activeControllerClientId;
    private long _leaseEpoch;
    private CancellationTokenSource? _grantLifetime;
    private string? _lastTakeoverReason;
    private DateTimeOffset? _lastTakeoverUtc;

    public string? ActiveControllerClientId
    {
        get { lock (_gate) return _activeControllerClientId; }
    }

    private bool OwnsControllerConnectionLocked(string clientId, string connectionToken) =>
        _activeControllerClientId == clientId && _clientOwnerTokens.TryGetValue(clientId, out var owner) &&
        owner == connectionToken;

    internal bool OwnsControllerConnection(string clientId, string connectionToken)
    {
        lock (_gate) return OwnsControllerConnectionLocked(clientId, connectionToken);
    }

    internal ControllerGrant? CaptureController(string clientId, string connectionToken)
    {
        lock (_gate)
        {
            if (!OwnsControllerConnectionLocked(clientId, connectionToken)) return null;
            _grantLifetime ??= new CancellationTokenSource();
            return new ControllerGrant(clientId, connectionToken, _leaseEpoch, _grantLifetime.Token);
        }
    }

    // Called while changing controller identity under _gate. CancelAsync marks the
    // token synchronously but runs socket/child cleanup outside the lease lock.
    private void AdvanceEpoch()
    {
        ++_leaseEpoch;
        if (_grantLifetime is null) return;
        _ = RevokeAsync(_grantLifetime);
        _grantLifetime = null;

        static async Task RevokeAsync(CancellationTokenSource previous)
        {
            using (previous) await previous.CancelAsync().ConfigureAwait(false);
        }
    }

    public long LeaseEpoch
    {
        get { lock (_gate) return _leaseEpoch; }
    }

    internal bool OwnsConnection(string clientId, string connectionToken)
    {
        lock (_gate) return _clientOwnerTokens.TryGetValue(clientId, out var token) && token == connectionToken;
    }

    public int ConnectedClientsCount
    {
        get { lock (_gate) return _clients.Count; }
    }

    internal bool HasMcuScopeSubscribers
    {
        get { lock (_gate) return _scopeSubscribers.Count != 0; }
    }

    // A subscription belongs to one registered socket. Controller leases can
    // move independently and a replacement desktop socket may reuse its ID.
    internal void SetMcuScopeSubscription(string clientId, string ownerToken, bool enabled)
    {
        lock (_gate)
        {
            if (!_clientOwnerTokens.TryGetValue(clientId, out var owner) || owner != ownerToken) return;
            if (enabled) _scopeSubscribers.Add(ownerToken);
            else _scopeSubscribers.Remove(ownerToken);
        }
    }

    public string? LastTakeoverReason
    {
        get { lock (_gate) return _lastTakeoverReason; }
    }

    public DateTimeOffset? LastTakeoverUtc
    {
        get { lock (_gate) return _lastTakeoverUtc; }
    }

    public static string NormalizeClientKind(string? clientKind) =>
        string.Equals(clientKind?.Trim(), "electron", StringComparison.OrdinalIgnoreCase)
            ? "electron"
            : "browser";

    public LeaseChangeResult RegisterClient(string clientId, string? clientKind, string? clientLabel)
    {
        TryRegisterClient(clientId, clientKind, clientLabel, ownerToken: null, out var result, replaceExistingOwner: true);
        return result;
    }

    /// <summary>
    /// Registers or refreshes a client slot while enforcing per-connection ownership.
    /// Returns <see langword="false"/> without mutating state when <paramref name="clientId"/>
    /// is already bound to a different active connection token and <paramref name="replaceExistingOwner"/> is false.
    /// </summary>
    public bool TryRegisterClient(
        string clientId,
        string? clientKind,
        string? clientLabel,
        string? ownerToken,
        out LeaseChangeResult result,
        bool replaceExistingOwner = false)
    {
        if (string.IsNullOrWhiteSpace(clientId))
            throw new ArgumentException("Client ID must not be empty.", nameof(clientId));

        var id = clientId.Trim();
        var kind = NormalizeClientKind(clientKind);
        var label = string.IsNullOrWhiteSpace(clientLabel)
            ? (kind == "electron" ? "Electron Desktop" : "Web Browser")
            : clientLabel.Trim();

        lock (_gate)
        {
            var prevActive = _activeControllerClientId;
            var existingIdx = _clients.FindIndex(c => string.Equals(c.ClientId, id, StringComparison.Ordinal));

            if (existingIdx >= 0
                && !replaceExistingOwner
                && !string.IsNullOrWhiteSpace(ownerToken)
                && _clientOwnerTokens.TryGetValue(id, out var existingToken)
                && !string.Equals(existingToken, ownerToken, StringComparison.Ordinal))
            {
                result = new LeaseChangeResult(
                    LeaseChanged: false,
                    LeaseEpoch: _leaseEpoch,
                    PreviousControllerClientId: prevActive,
                    ActiveControllerClientId: _activeControllerClientId,
                    ConnectedClientsCount: _clients.Count);
                return false;
            }

            var info = new ConnectedClientInfo(id, kind, label, DateTimeOffset.UtcNow);
            if (existingIdx >= 0)
            {
                _clients[existingIdx] = info with { ConnectedAtUtc = _clients[existingIdx].ConnectedAtUtc };
            }
            else
            {
                _clients.Add(info);
            }

            var replacesController = false;
            if (!string.IsNullOrWhiteSpace(ownerToken))
            {
                // A superseded socket no longer owns the slot when it closes.
                if (_clientOwnerTokens.TryGetValue(id, out var previous) && previous != ownerToken)
                {
                    _scopeSubscribers.Remove(previous);
                    replacesController = id == _activeControllerClientId;
                }
                _clientOwnerTokens[id] = ownerToken;
            }

            var leaseChanged = false;
            if (_activeControllerClientId is null || replacesController)
            {
                _activeControllerClientId = id;
                AdvanceEpoch();
                leaseChanged = true;
            }
            else if (existingIdx < 0)
            {
                // Connected count changed so followers & controller should observe updated lease state.
                leaseChanged = true;
            }

            result = new LeaseChangeResult(
                LeaseChanged: leaseChanged,
                LeaseEpoch: _leaseEpoch,
                PreviousControllerClientId: prevActive,
                ActiveControllerClientId: _activeControllerClientId,
                ConnectedClientsCount: _clients.Count);
            return true;
        }
    }

    public TakeoverResult Takeover(string clientId, string? reason = null, string? ownerToken = null)
    {
        if (string.IsNullOrWhiteSpace(clientId))
            return new TakeoverResult(false, "Client ID is required.", LeaseEpoch, ActiveControllerClientId, ActiveControllerClientId);

        var id = clientId.Trim();
        lock (_gate)
        {
            var target = _clients.FirstOrDefault(c => string.Equals(c.ClientId, id, StringComparison.Ordinal));
            if (target is null || (ownerToken is not null &&
                (!_clientOwnerTokens.TryGetValue(id, out var owner) || owner != ownerToken)))
            {
                return new TakeoverResult(false, $"Client '{id}' is not connected.", _leaseEpoch, _activeControllerClientId, _activeControllerClientId);
            }

            var prev = _activeControllerClientId;
            _activeControllerClientId = target.ClientId;
            AdvanceEpoch();
            _lastTakeoverReason = string.IsNullOrWhiteSpace(reason) ? "user-requested" : reason.Trim();
            _lastTakeoverUtc = DateTimeOffset.UtcNow;

            return new TakeoverResult(
                Succeeded: true,
                Error: null,
                LeaseEpoch: _leaseEpoch,
                PreviousControllerClientId: prev,
                ActiveControllerClientId: _activeControllerClientId);
        }
    }

    public LeaseChangeResult UnregisterClient(string clientId, string? ownerToken = null)
    {
        if (string.IsNullOrWhiteSpace(clientId))
        {
            lock (_gate)
                return new LeaseChangeResult(false, _leaseEpoch, _activeControllerClientId, _activeControllerClientId, _clients.Count);
        }

        var id = clientId.Trim();
        lock (_gate)
        {
            var prev = _activeControllerClientId;
            if (!string.IsNullOrWhiteSpace(ownerToken)
                && _clientOwnerTokens.TryGetValue(id, out var currentToken)
                && !string.Equals(currentToken, ownerToken, StringComparison.Ordinal))
            {
                return new LeaseChangeResult(false, _leaseEpoch, prev, _activeControllerClientId, _clients.Count);
            }

            var removed = _clients.RemoveAll(c => string.Equals(c.ClientId, id, StringComparison.Ordinal)) > 0;
            if (_clientOwnerTokens.Remove(id, out var token))
                _scopeSubscribers.Remove(token);
            if (!removed)
            {
                return new LeaseChangeResult(false, _leaseEpoch, prev, _activeControllerClientId, _clients.Count);
            }

            if (string.Equals(_activeControllerClientId, id, StringComparison.Ordinal))
            {
                _activeControllerClientId = _clients.Count > 0 ? _clients[0].ClientId : null;
                AdvanceEpoch();
            }

            return new LeaseChangeResult(
                LeaseChanged: true,
                LeaseEpoch: _leaseEpoch,
                PreviousControllerClientId: prev,
                ActiveControllerClientId: _activeControllerClientId,
                ConnectedClientsCount: _clients.Count);
        }
    }

    public bool IsActiveController(string? clientId)
    {
        if (string.IsNullOrWhiteSpace(clientId)) return false;
        lock (_gate)
        {
            return _activeControllerClientId is not null
                && string.Equals(_activeControllerClientId, clientId.Trim(), StringComparison.Ordinal);
        }
    }

    public ControlLeaseStateDto GetStateForClient(string? clientId)
    {
        lock (_gate)
        {
            var active = _activeControllerClientId is null
                ? null
                : _clients.FirstOrDefault(c => string.Equals(c.ClientId, _activeControllerClientId, StringComparison.Ordinal));

            var isSelf = !string.IsNullOrWhiteSpace(clientId)
                && _activeControllerClientId is not null
                && string.Equals(_activeControllerClientId, clientId.Trim(), StringComparison.Ordinal);

            return new ControlLeaseStateDto(
                ActiveControllerClientId: active?.ClientId,
                ActiveControllerKind: active?.ClientKind,
                ActiveControllerLabel: active?.ClientLabel,
                IsSelfActiveController: isSelf,
                ConnectedClientsCount: _clients.Count,
                LeaseEpoch: _leaseEpoch);
        }
    }

    public IReadOnlyList<ConnectedClientInfo> GetConnectedClients()
    {
        lock (_gate)
            return _clients.ToArray();
    }
}
