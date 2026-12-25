using System.Diagnostics;
using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Physics;

public sealed unsafe partial class MujocoArenaPhysicsWorld
{
    public double SimulationSeconds
    {
        get
        {
            lock (_sync)
            {
                ObjectDisposedException.ThrowIf(_disposed, this);
                return MujocoNative.ReadDouble(_data, MujocoNative.OffDataTime);
            }
        }
    }

    // Keep the existing world epoch when attaching a board to a running arena.
    // Integrate at exactly 1 kHz, then anchor the solver time to the integer board clock.
    public void StepHardware(RobotSlotId slot, ReadOnlySpan<double> torques, double epoch, long timeUs,
        CancellationToken ownership = default)
    {
        lock (_sync)
        {
            ownership.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (!_activeBySlot.ContainsKey(slot)) throw new InvalidOperationException("Missing hardware robot.");
            double target = epoch + timeUs / 1_000_000.0;
            double before = MujocoNative.ReadDouble(_data, MujocoNative.OffDataTime);
            if (Math.Abs(target - before - .001) > 1e-9)
                throw new InvalidOperationException("MuJoCo and board clocks are out of step.");
            ApplyExternalJointTorques(slot, torques);
            AdvanceUnlocked(.001, 1, null);
            MujocoNative.WriteDouble(_data, MujocoNative.OffDataTime, target);
        }
    }

    /// <summary>
    /// Advances the entire MuJoCo physics world by dtSeconds (subdivided into 400 Hz fixed MuJoCo substeps)
    /// for ALL active + offline robots simultaneously.
    /// </summary>
    public void StepWorld(
        float dtSeconds,
        IReadOnlyDictionary<RobotSlotId, RobotDriveInput> inputsBySlot)
    {
        lock (_sync)
        {
            if (_disposed || _activeBySlot.Count == 0) return;
            // The UI revokes the session without taking the solver lock. Reclaim
            // its tires and suspension before the first direct-drive substep.
            foreach (var binding in _activeBySlot.Values)
                if (binding.HardwareOwner.IsCancellationRequested) SetHardwareMode(binding, false, 0);
            var dt = Math.Clamp(dtSeconds, 0f, 0.1f);
            if (dt <= 0) return;
            var substeps = Math.Max(1, (int)MathF.Round(dt / PhysicsSubstepSec));
            substeps = Math.Min(substeps, 40);
            AdvanceUnlocked(dt / substeps, substeps, inputsBySlot);
        }
    }

    private void AdvanceUnlocked(double dt, int substeps, IReadOnlyDictionary<RobotSlotId, RobotDriveInput>? inputs)
    {
        MujocoNative.WriteDouble(_model, MujocoNative.OffModelOptTimestep, dt);
        long start = Stopwatch.GetTimestamp();
        for (var s = 0; s < substeps; s++)
            StepSingleSubstepUnlocked((float)dt, inputs, isFirstSubstep: s == 0);
        double elapsed = Stopwatch.GetElapsedTime(start).TotalMilliseconds;
        _lastStepMs = elapsed / substeps;
        _stepMsAccum += elapsed;
        _totalSubsteps += substeps;
    }

    private void StepSingleSubstepUnlocked(
        float dt,
        IReadOnlyDictionary<RobotSlotId, RobotDriveInput>? inputsBySlot,
        bool isFirstSubstep)
    {
        var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
        var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
        var ctrl = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataCtrl);
        var xfrc = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXfrcApplied);
        var xmat = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXmat);

        // Snapshot safe state before substep (Layer 4 circuit breaker)
        foreach (var b in _activeBySlot.Values)
            CaptureSafeSnapshotUnlocked(b);

        // 1. Inspect current contacts for grounding, wall contact, and Layer 2 deep-penetration velocity clamping
        AnalyzeContactsAndClampDepenetrationUnlocked(qvel, dt);

        // 2. Compute & apply forces/torques for every active robot; keep parked slots frozen with zero cost
        var asleep = MujocoNative.ReadInt32Ptr(_data, MujocoNative.OffDataTreeAsleep);
        foreach (var b in _pool)
        {
            if (b.AssignedSlot is null)
            {
                // After a release the solver needs a few quiet steps to put the
                // whole tree to sleep. External gravity compensation prevents it.
                if (asleep[b.TreeId] < 0)
                    new Span<double>(qvel + b.RootDofAdr, b.SafeQpos.Length - 1).Clear();
                continue;
            }
            var slot = b.AssignedSlot.Value;
            var rawInput = inputsBySlot?.GetValueOrDefault(slot) ?? default;
            var stepInput = isFirstSubstep ? rawInput : rawInput with { JumpJustPressed = false };
            ApplyDirectControllerUnlocked(b, dt, in stepInput, qpos, qvel, ctrl, xfrc, xmat);
        }

        // 3. Advance official MuJoCo rigid-body + contact solver!
        MujocoNative.mj_step(_model, _data);
        RestorePropJoints(qpos, qvel);

        // 4. Post-step Layer 2 depenetration speed clamp + Layer 4 NaN/velocity/bounds circuit breaker
        AnalyzeContactsAndClampDepenetrationUnlocked(qvel, 0f);
        EnforceCircuitBreakerAndSyncOutputsUnlocked(qpos, qvel, inputsBySlot is null);
        if (_lidars.Count != 0) SampleLidars(qpos);
    }

    private void AnalyzeContactsAndClampDepenetrationUnlocked(double* qvel, float dtDecay)
    {
        foreach (var b in _activeBySlot.Values)
        {
            if (dtDecay > 0f)
                b.GroundContactGraceTimer = MathF.Max(0f, b.GroundContactGraceTimer - dtDecay);
            b.HitWallLastStep = false;
            b.WallNormals.Clear();
            b.Separation = default;
            b.WallGraceSeconds = Math.Max(0, b.WallGraceSeconds - dtDecay);
        }

        var ncon = MujocoNative.ReadInt32(_data, MujocoNative.OffDataNCon);
        var contactsBase = ncon > 0 ? MujocoNative.ReadBytePtr(_data, MujocoNative.OffDataContact) : null;
        var geomBody = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomBodyId);

        for (var c = 0; c < ncon; c++)
        {
            var cp = contactsBase + c * MujocoNative.SizeOfContact;
            var dist = *(double*)(cp + MujocoNative.OffContactDist);
            var g1 = *(int*)(cp + MujocoNative.OffContactGeom1);
            var g2 = *(int*)(cp + MujocoNative.OffContactGeom2);
            var frame = (double*)(cp + MujocoNative.OffContactFrame);
            // Contact normal points from geom1 -> geom2
            double nx = frame[0], ny = frame[1], nz = frame[2];

            var b1 = g1 >= 0 ? geomBody[g1] : 0;
            var b2 = g2 >= 0 ? geomBody[g2] : 0;

            var hasR1 = _bodyIdToBinding.TryGetValue(b1, out var r1) && r1.AssignedSlot.HasValue;
            var hasR2 = _bodyIdToBinding.TryGetValue(b2, out var r2) && r2.AssignedSlot.HasValue;

            if (dist < -PeakLegPenetrationM &&
                ((hasR1 && b2 == 0 && IsLegLink(r1!, b1)) || (hasR2 && b1 == 0 && IsLegLink(r2!, b2))))
                PeakLegPenetrationM = -dist;

            if (hasR1 && r1 is not null)
            {
                // Normal pushing ON r1 is -n
                double rnx = -nx, rny = -ny, rnz = -nz;
                if (rnz > 0.52 && r1.JumpLockoutTimer <= 0f) r1.GroundContactGraceTimer = 0.03f;
                else if (Math.Abs(rnz) < 0.35 && !hasR2) RecordWall(r1, rnx, rny, dist, b2 == 0);

                // Layer 2 anti-clipping: clamp deep-penetration depenetration outward velocity!
                if (dist < -0.005)
                    ClampOutwardVelocityAlongNormal(qvel, r1.RootDofAdr, rnx, rny, rnz, MaxDepenetrationSpeedMps);
            }

            if (hasR2 && r2 is not null)
            {
                // Normal pushing ON r2 is +n
                if (nz > 0.52 && r2.JumpLockoutTimer <= 0f) r2.GroundContactGraceTimer = 0.03f;
                else if (Math.Abs(nz) < 0.35 && !hasR1) RecordWall(r2, nx, ny, dist, b1 == 0);

                if (dist < -0.005)
                    ClampOutwardVelocityAlongNormal(qvel, r2.RootDofAdr, nx, ny, nz, MaxDepenetrationSpeedMps);
            }
        }

        foreach (var b in _activeBySlot.Values)
        {
            b.IsGrounded = b.JumpLockoutTimer <= 0f && b.GroundContactGraceTimer > 0f;
            if (dtDecay != 0 || b.Separation == default) continue;

            // Correct the deepest static overlap once per step. Multiple contacts on a
            // tessellated wall must not compound into a kick or change vertical velocity.
            var pos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos) + b.RootQposAdr;
            var vel = qvel + b.RootDofAdr;
            var normal = Vector2.Normalize(b.Separation);
            var distance = Math.Min(.012, b.Separation.Length() - .002);
            pos[0] += distance * normal.X;
            pos[1] += distance * normal.Y;
            var inward = Math.Min(0, vel[0] * normal.X + vel[1] * normal.Y);
            vel[0] -= inward * normal.X;
            vel[1] -= inward * normal.Y;
        }
    }

    private static void RecordWall(RobotSlotBinding b, double x, double y, double distance, bool isStatic)
    {
        var normal = Vector2.Normalize(new Vector2((float)x, (float)y));
        b.HitWallLastStep = true;
        b.WallGraceSeconds = .035f;
        b.WallNormals.Add(normal);
        if (isStatic && distance < -.006 && distance * distance > b.Separation.LengthSquared())
            b.Separation = normal * (float)-distance;
    }

    private static bool IsLegLink(RobotSlotBinding b, int body) =>
        body == b.LeftCalfBodyId || body == b.RightCalfBodyId ||
        body == b.LeftThighBodyId || body == b.RightThighBodyId;

    private static void ClampOutwardVelocityAlongNormal(double* qvel, int dofAdr, double nx, double ny, double nz, double maxSpeed)
    {
        var vx = qvel[dofAdr + 0];
        var vy = qvel[dofAdr + 1];
        var vz = qvel[dofAdr + 2];
        var vn = vx * nx + vy * ny + vz * nz;
        if (vn > maxSpeed)
        {
            var excess = vn - maxSpeed;
            qvel[dofAdr + 0] -= excess * nx;
            qvel[dofAdr + 1] -= excess * ny;
            qvel[dofAdr + 2] -= excess * nz;
        }
    }

    /// <summary>
    /// Layer 3 Anti-Clipping: runs pure geometric collision detection (mj_fwdPosition + mj_collision)
    /// and iteratively shifts overlapping robot qpos smoothly along the minimum-penetration horizontal/upward
    /// separation vector while zeroing the inward velocity component in qvel.
    /// Guarantees smooth nearest push-out with zero explosive solver impulse!
    /// </summary>
    private void ResolveOverlapsSmoothlyUnlocked(RobotSlotBinding? targetOnly)
    {
        var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
        var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
        var geomBody = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomBodyId);

        const int maxIterations = 24;
        for (var iter = 0; iter < maxIterations; iter++)
        {
            MujocoNative.mj_fwdPosition(_model, _data);
            MujocoNative.mj_collision(_model, _data);

            var ncon = MujocoNative.ReadInt32(_data, MujocoNative.OffDataNCon);
            if (ncon <= 0) break;

            var contactsBase = MujocoNative.ReadBytePtr(_data, MujocoNative.OffDataContact);
            var pushedAny = false;

            foreach (var b in _activeBySlot.Values)
            {
                if (targetOnly is not null && !ReferenceEquals(b, targetOnly))
                    continue;

                double sumDx = 0, sumDy = 0, sumDz = 0;
                double maxPen = 0;
                double worstNx = 0, worstNy = 0, worstNz = 0;

                for (var c = 0; c < ncon; c++)
                {
                    var cp = contactsBase + c * MujocoNative.SizeOfContact;
                    var dist = *(double*)(cp + MujocoNative.OffContactDist);
                    if (dist >= -0.003) continue; // ignore normal tiny resting contact

                    var g1 = *(int*)(cp + MujocoNative.OffContactGeom1);
                    var g2 = *(int*)(cp + MujocoNative.OffContactGeom2);
                    var b1 = g1 >= 0 ? geomBody[g1] : 0;
                    var b2 = g2 >= 0 ? geomBody[g2] : 0;

                    var is1 = b.OwnedBodyIds.Contains(b1);
                    var is2 = b.OwnedBodyIds.Contains(b2);
                    if (is1 == is2) continue;

                    var frame = (double*)(cp + MujocoNative.OffContactFrame);
                    double nx = is2 ? frame[0] : -frame[0];
                    double ny = is2 ? frame[1] : -frame[1];
                    double nz = is2 ? frame[2] : -frame[2];

                    // Ignore normal downward floor support penetration < 1.8cm
                    if (nz > 0.70 && dist > -0.018) continue;

                    var pen = -dist;
                    if (pen > maxPen)
                    {
                        maxPen = pen;
                        worstNx = nx;
                        worstNy = ny;
                        worstNz = nz;
                    }

                    // Prefer horizontal separation unless obstacle is directly underneath (push up cleanly, never push into floor!)
                    var dzPush = nz > 0.25 ? nz * pen : 0.0;
                    sumDx += nx * pen;
                    sumDy += ny * pen;
                    sumDz += dzPush;
                }

                // Also enforce comfortable robot-robot center clearance (0.54m) on overlapping respawns/revives!
                foreach (var other in _activeBySlot.Values)
                {
                    if (ReferenceEquals(other, b)) continue;
                    var dxR = qpos[b.RootQposAdr + 0] - qpos[other.RootQposAdr + 0];
                    var dyR = qpos[b.RootQposAdr + 1] - qpos[other.RootQposAdr + 1];
                    var dzR = Math.Abs(qpos[b.RootQposAdr + 2] - qpos[other.RootQposAdr + 2]);
                    if (dzR > 0.55) continue;
                    var distR = Math.Sqrt(dxR * dxR + dyR * dyR);
                    const double minRobotSep = 0.54;
                    if (distR < minRobotSep)
                    {
                        var penR = minRobotSep - distR;
                        double rnx = distR > 1e-4 ? dxR / distR : 1.0;
                        double rny = distR > 1e-4 ? dyR / distR : 0.0;
                        if (penR > maxPen)
                        {
                            maxPen = penR;
                            worstNx = rnx;
                            worstNy = rny;
                            worstNz = 0.0;
                        }
                        sumDx += rnx * penR;
                        sumDy += rny * penR;
                    }
                }

                if (maxPen <= 0.003) continue;

                var len = Math.Sqrt(sumDx * sumDx + sumDy * sumDy + sumDz * sumDz);
                if (len < 1e-6)
                {
                    // Fallback radial nudge away from arena boundary or obstacle center
                    var rx = qpos[b.RootQposAdr + 0];
                    var ry = qpos[b.RootQposAdr + 1];
                    var rLen = Math.Sqrt(rx * rx + ry * ry);
                    sumDx = rLen > 0.1 ? -rx / rLen : 1.0;
                    sumDy = rLen > 0.1 ? -ry / rLen : 0.0;
                    sumDz = 0.0;
                    len = 1.0;
                }

                var step = Math.Clamp(maxPen + 0.006, 0.005, 0.09);
                var ux = sumDx / len;
                var uy = sumDy / len;
                var uz = sumDz / len;

                var nextX = qpos[b.RootQposAdr + 0] + ux * step;
                var nextY = qpos[b.RootQposAdr + 1] + uy * step;
                var nextZ = qpos[b.RootQposAdr + 2] + Math.Max(0.0, uz * step);

                if (!IsInfinite)
                {
                    nextX = Math.Clamp(nextX, PlayableMinX + 0.28, PlayableMaxX - 0.28);
                    nextY = Math.Clamp(nextY, -PlayableMaxZ + 0.28, -PlayableMinZ - 0.28);
                }

                qpos[b.RootQposAdr + 0] = nextX;
                qpos[b.RootQposAdr + 1] = nextY;
                qpos[b.RootQposAdr + 2] = nextZ;

                // Zero any velocity pushing INTO the obstacle along worst contact normal
                double vn = qvel[b.RootDofAdr + 0] * worstNx +
                            qvel[b.RootDofAdr + 1] * worstNy +
                            qvel[b.RootDofAdr + 2] * worstNz;
                if (vn < 0.0)
                {
                    qvel[b.RootDofAdr + 0] -= vn * worstNx;
                    qvel[b.RootDofAdr + 1] -= vn * worstNy;
                    qvel[b.RootDofAdr + 2] -= vn * worstNz;
                }

                _antiClipPushCount++;
                pushedAny = true;
            }

            if (!pushedAny) break;
        }
    }

    private void EnforceCircuitBreakerAndSyncOutputsUnlocked(double* qpos, double* qvel, bool hardware)
    {
        var anyRollback = false;
        foreach (var b in _activeBySlot.Values)
        {
            var bad = false;
            for (var k = 0; k < b.SafeQpos.Length; k++)
                if (!double.IsFinite(qpos[b.RootQposAdr + k])) { bad = true; break; }
            for (var k = 0; k < b.SafeQpos.Length - 1 && !bad; k++)
                if (!double.IsFinite(qvel[b.RootDofAdr + k])) { bad = true; break; }

            if (!bad)
            {
                var z = qpos[b.RootQposAdr + 2];
                if (z < -5.0 || z > 15.0) bad = true;
            }

            if (bad)
            {
                _circuitBreakerTrips++;
                if (b.HasSafeSnapshot)
                {
                    RestoreSafeSnapshotZeroVelUnlocked(b, qpos, qvel);
                }
                else
                {
                    var spawn = IdealRobotController.GetOfficialSpawn(MapId, b.AssignedSlot ?? RobotSlotId.Red3Infantry);
                    ResetBindingPoseUnlocked(b, spawn.PosXZ, spawn.YawRad, 0f);
                }
                anyRollback = true;
                continue;
            }

            // Clamp extreme linear & angular velocities (Layer 4 guardrails)
            double vx = qvel[b.RootDofAdr + 0], vy = qvel[b.RootDofAdr + 1], vz = qvel[b.RootDofAdr + 2];
            var vMag = Math.Sqrt(vx * vx + vy * vy + vz * vz);
            if (vMag > MaxLinearSpeedMps)
            {
                var s = MaxLinearSpeedMps / vMag;
                qvel[b.RootDofAdr + 0] = vx * s;
                qvel[b.RootDofAdr + 1] = vy * s;
                qvel[b.RootDofAdr + 2] = vz * s;
            }

            double wx = qvel[b.RootDofAdr + 3], wy = qvel[b.RootDofAdr + 4], wz = qvel[b.RootDofAdr + 5];
            var wMag = Math.Sqrt(wx * wx + wy * wy + wz * wz);
            if (wMag > MaxAngularSpeedRadS)
            {
                var s = MaxAngularSpeedRadS / wMag;
                qvel[b.RootDofAdr + 3] = wx * s;
                qvel[b.RootDofAdr + 4] = wy * s;
                qvel[b.RootDofAdr + 5] = wz * s;
            }

            // Hard playable boundary failsafe for bounded arenas (never clamps LabFlat!)
            if (!IsInfinite)
            {
                var r = b.Package.CollisionRadiusM;
                var minX = PlayableMinX + r * 0.5;
                var maxX = PlayableMaxX - r * 0.5;
                var minY = -PlayableMaxZ + r * 0.5;
                var maxY = -PlayableMinZ - r * 0.5;
                if (qpos[b.RootQposAdr + 0] < minX) { qpos[b.RootQposAdr + 0] = minX; qvel[b.RootDofAdr + 0] = Math.Max(0.0, qvel[b.RootDofAdr + 0]); b.HitWallLastStep = true; }
                if (qpos[b.RootQposAdr + 0] > maxX) { qpos[b.RootQposAdr + 0] = maxX; qvel[b.RootDofAdr + 0] = Math.Min(0.0, qvel[b.RootDofAdr + 0]); b.HitWallLastStep = true; }
                if (qpos[b.RootQposAdr + 1] < minY) { qpos[b.RootQposAdr + 1] = minY; qvel[b.RootDofAdr + 1] = Math.Max(0.0, qvel[b.RootDofAdr + 1]); b.HitWallLastStep = true; }
                if (qpos[b.RootQposAdr + 1] > maxY) { qpos[b.RootQposAdr + 1] = maxY; qvel[b.RootDofAdr + 1] = Math.Min(0.0, qvel[b.RootDofAdr + 1]); b.HitWallLastStep = true; }
            }
        }

        if (anyRollback)
            MujocoNative.mj_forward(_model, _data);
        else
        {
            // mj_step integrates qpos/qvel last. Refresh the pose used by both
            // controllers and the IMU velocities without repeating the solve.
            MujocoNative.mj_kinematics(_model, _data);
            if (hardware || _lidars.Count != 0)
            {
                MujocoNative.mj_comPos(_model, _data);
                MujocoNative.mj_comVel(_model, _data);
            }
        }

        foreach (var b in _activeBySlot.Values)
            SyncBindingOutputsFromDataUnlocked(b);
    }

    private void CaptureSafeSnapshotUnlocked(RobotSlotBinding b)
    {
        var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
        new ReadOnlySpan<double>(qpos + b.RootQposAdr, b.SafeQpos.Length).CopyTo(b.SafeQpos);
        b.HasSafeSnapshot = true;
    }

    private static void RestoreSafeSnapshotZeroVelUnlocked(RobotSlotBinding b, double* qpos, double* qvel)
    {
        b.SafeQpos.CopyTo(new Span<double>(qpos + b.RootQposAdr, b.SafeQpos.Length));
        new Span<double>(qvel + b.RootDofAdr, b.SafeQpos.Length - 1).Clear();
    }

    private void SyncBindingOutputsFromDataUnlocked(RobotSlotBinding b)
    {
        var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
        var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
        var xpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXpos);
        var xmat = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXmat);

        var bx = (float)xpos[b.BaseBodyId * 3 + 0];
        var byMj = (float)xpos[b.BaseBodyId * 3 + 1];
        var bzMj = (float)xpos[b.BaseBodyId * 3 + 2];

        // Foot Y = lowest contact point of left/right wheel bottoms (wheel center Z - wheelRadius)
        float footY = float.MaxValue;
        foreach (int wheel in b.WheelBodies) footY = MathF.Min(footY, (float)xpos[wheel * 3 + 2] - b.Package.WheelRadiusM);

        b.ChassisBasePosGltf = new Vector3(bx, bzMj, -byMj);
        b.FootPositionGltf = new Vector3(bx, footY, -byMj);
        b.VelocityGltf = new Vector3(
            (float)qvel[b.RootDofAdr + 0],
            (float)qvel[b.RootDofAdr + 2],
            (float)(-qvel[b.RootDofAdr + 1]));

        var rm = xmat + b.BaseBodyId * 9;
        b.ChassisYawRad = WrapAngleRad((float)Math.Atan2(rm[3], rm[0]));
        b.ChassisPitchRad = (float)Math.Asin(Math.Clamp(rm[6], -1.0, 1.0));
        b.ChassisRollRad = (float)Math.Atan2(rm[7], rm[8]);
        b.ChassisYawRateRadS = (float)qvel[b.RootDofAdr + 5];

        if (b.ExternalJointTorquesNm is not null)
        {
            // Use the actual sight axis in world coordinates. Adding hinge
            // angles would couple chassis roll and pitch into the FPV camera.
            var sight = xmat + b.PitchBodyId * 9;
            var axis = b.SightAxis;
            var forward = new Vector3(
                (float)(sight[0] * axis.X + sight[1] * axis.Y + sight[2] * axis.Z),
                (float)(sight[3] * axis.X + sight[4] * axis.Y + sight[5] * axis.Z),
                (float)(sight[6] * axis.X + sight[7] * axis.Y + sight[8] * axis.Z));
            b.GimbalWorldYawRad = MathF.Atan2(forward.Y, forward.X);
            b.GimbalPitchRad = MathF.Asin(Math.Clamp(forward.Z, -1, 1));
            if (b.FoldGeometry is { } geometry)
            {
                var pitch1 = (float)qpos[b.FoldPitchQpos];
                var smallYaw = (float)qpos[b.SmallYawQpos];
                var folded = pitch1 <= geometry.PitchFoldRad + .03f;
                // Resume the ordered direct trajectory from the measured hinges.
                b.Fold = new(smallYaw, pitch1, folded);
            }
        }
        if (b.FoldGeometry is not null)
        {
            // The second pitch pivot moves with both yaw hinges and the first pitch.
            // Sample the same body transforms as rendering, including remote mj_forward poses.
            var yaw = xpos + b.YawBodyId * 3;
            var pitch = xpos + b.PitchBodyId * 3;
            var basis = xmat + b.YawBodyId * 9;
            b.Pivots = new GimbalPivots(new((float)yaw[0], (float)yaw[1], (float)yaw[2]),
                new((float)basis[2], (float)basis[5], (float)basis[8]),
                new((float)pitch[0], (float)pitch[1], (float)pitch[2]), b.GimbalWorldYawRad);
        }
        if (!b.Package.Kinematics.HasLegs) return;
        b.LeftHipRad = (float)qpos[b.LeftHipQposAdr];
        b.LeftKneeRad = (float)qpos[b.LeftKneeQposAdr];
        b.RightHipRad = (float)qpos[b.RightHipQposAdr];
        b.RightKneeRad = (float)qpos[b.RightKneeQposAdr];
    }
}
