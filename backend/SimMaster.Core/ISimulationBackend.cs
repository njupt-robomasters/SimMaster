using L = SimMaster.Core.LocalizationService;
using System.Numerics;

namespace SimMaster.Core;

public sealed record SimulatedRobotSnapshot(
    string RobotId,
    string DisplayName,
    SeatRole Team,
    Vector3 Position,
    float YawDegrees,
    int Hp,
    int MaxHp);

public interface ISimulationBackend
{
    string BackendName { get; }
    bool IsConnected { get; }
    string StatusSummary { get; }
    IReadOnlyList<SimulatedRobotSnapshot> GetRobots();
    void Step(double deltaSeconds);
}

public sealed class NullSimulationBackend : ISimulationBackend
{
    public string BackendName => L.Get("iSimulationBackend.NoSimulationBackend");
    public bool IsConnected => false;
    public string StatusSummary => L.Get("iSimulationBackend.VehiclePhysicsAndMcuSimulationUnavailable");

    public IReadOnlyList<SimulatedRobotSnapshot> GetRobots() => Array.Empty<SimulatedRobotSnapshot>();

    public void Step(double deltaSeconds)
    {
        // No-op when no external physics/MCU backend is attached.
    }
}
