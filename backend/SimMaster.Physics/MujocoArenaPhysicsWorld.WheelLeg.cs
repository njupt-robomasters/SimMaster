using SimMaster.Core;

namespace SimMaster.Physics;

public sealed unsafe partial class MujocoArenaPhysicsWorld
{
    private void ApplyDirectControllerUnlocked(
        RobotSlotBinding b,
        float dt,
        in RobotDriveInput input,
        double* qpos,
        double* qvel,
        double* ctrl,
        double* xfrc,
        double* xmat)
    {
        if (b.JumpLockoutTimer > 0f) b.JumpLockoutTimer = MathF.Max(0f, b.JumpLockoutTimer - dt);
        if (input.JumpHeightM <= 0) b.JumpBufferTimer = 0f;
        else if (input.JumpJustPressed && b.Package.Kinematics.CanJump) b.JumpBufferTimer = 0.09f;
        else if (b.JumpBufferTimer > 0f) b.JumpBufferTimer = MathF.Max(0f, b.JumpBufferTimer - dt);
        if (b.IsGrounded) b.CoyoteTimer = 0.08f;
        else if (b.CoyoteTimer > 0f) b.CoyoteTimer = MathF.Max(0f, b.CoyoteTimer - dt);

        if (b.ExternalJointTorquesNm is not null)
        {
            b.LegDriveRateMps = 0;
            for (int i = 0; i < b.Actuators.Length; i++)
                if (b.Actuators[i] >= 0) ctrl[b.Actuators[i]] = b.ExternalJointTorquesNm[i];
            for (var k = 0; k < 6; k++) xfrc[b.BaseBodyId * 6 + k] = 0.0;
            return;
        }

        var cfg = b.Package.DirectDrive;
        var hasLegs = b.Package.Kinematics.HasLegs;
        var followWheels = !b.Package.Kinematics.CanStrafe;
        var effectiveSpinRate = b.DirectSpinRateOverrideRadS ?? _globalDrive?.DirectControlSpinRateRadS ?? cfg.SpinTopRateRadS;
        var effectiveMoveSpeed = b.DirectMoveSpeedOverrideMps ?? _globalDrive?.DirectControlMoveSpeedMps ?? cfg.MaxSpeedMps;
        var wasSpinning = b.IsSpinning;
        b.IsSpinning = effectiveSpinRate > 0 && input.SpinCcw != input.SpinCw;
        b.SpinDirection = b.IsSpinning ? (input.SpinCcw ? 1 : -1) : 0;
        var inFwd = Math.Clamp(input.MoveForward, -1f, 1f);
        var inRight = Math.Clamp(input.MoveRight, -1f, 1f);
        // With ordinary wheels the chassis turns under the sight. Omni and spin
        // drives keep their world-space vector, including diagonal motion.
        var targetYaw = b.GimbalWorldYawRad;
        if (followWheels && !b.IsSpinning && Math.Abs(inRight) > .01f)
        {
            targetYaw -= MathF.CopySign(MathF.PI / 2, inRight);
            inFwd = Math.Abs(inRight);
            inRight = 0;
        }
        var wishLen = MathF.Sqrt(inFwd * inFwd + inRight * inRight);
        var hasMove = effectiveMoveSpeed > 0 && wishLen > .01f;
        double mu = AppSettings.NormalizeWheelFriction(b.PowerControl.WheelFriction);
        var rm = xmat + b.BaseBodyId * 9;
        var turn = b.IsSpinning ? 0 : FollowAim(b, qpos, qvel, targetYaw, hasMove && !wasSpinning, mu);
        var yaw = (float)Math.Atan2(rm[3], rm[0]);
        var pitchUp = (float)Math.Asin(Math.Clamp(rm[6], -1.0, 1.0));
        var rollRight = (float)Math.Atan2(rm[7], rm[8]);
        // Keep acceleration and braking along the drive axis independent of the
        // tire's passive lateral constraint. A wheel pair resists side slip even
        // at rest. Omni wheels use the direction of the current input instead.
        var (fwdY, fwdX) = MathF.SinCos(followWheels && !b.IsSpinning ? yaw : b.GimbalWorldYawRad);
        var wishX = (fwdX * inFwd + fwdY * inRight) / Math.Max(1, wishLen);
        var wishY = (fwdY * inFwd - fwdX * inRight) / Math.Max(1, wishLen);
        if (!b.IsSpinning && b.IsGrounded && b.WallGraceSeconds <= 0 && (hasMove || followWheels))
        {
            double axisX = fwdX, axisY = fwdY;
            if (hasMove && !followWheels)
            {
                double norm = Math.Sqrt(wishX * wishX + wishY * wishY);
                axisX = wishX / norm;
                axisY = wishY / norm;
            }
            var v = qvel + b.RootDofAdr;
            var transverse = v[1] * axisX - v[0] * axisY;
            var brake = transverse * (1 - Math.Exp(-mu * dt / .004));
            v[0] += brake * axisY;
            v[1] -= brake * axisX;
        }
        double curVx = qvel[b.RootDofAdr];
        double curVy = qvel[b.RootDofAdr + 1];
        double curVz = qvel[b.RootDofAdr + 2];
        double wxB = qvel[b.RootDofAdr + 3];
        double wyB = qvel[b.RootDofAdr + 4];
        double wzB = qvel[b.RootDofAdr + 5];

        double liftN = hasLegs ? ApplySuspension(b, input, qpos, qvel, ctrl, dt) : 0;

        b.WantFold = input.Fold ?? b.WantFold;
        // The folded envelope assumes a level second pitch hinge. Keep the sight,
        // muzzle and collision hull together, and defer unfolding under the roof.
        var inTunnel = NeedsFoldClearance(b);
        if (inTunnel) b.GimbalPitchRad = 0;

        // Project the world sight into the tilted chassis frame. Subtracting
        // Euler angles would move the sight on ramps and on the first MCU handoff.
        var (sinYaw, cosYaw) = Math.SinCos(b.GimbalWorldYawRad);
        var (sinPitch, cosPitch) = Math.SinCos(b.GimbalPitchRad);
        double sightX = cosYaw * cosPitch, sightY = sinYaw * cosPitch;
        double localX = rm[0] * sightX + rm[3] * sightY + rm[6] * sinPitch;
        double localY = rm[1] * sightX + rm[4] * sightY + rm[7] * sinPitch;
        double localZ = rm[2] * sightX + rm[5] * sightY + rm[8] * sinPitch;
        var gimbalRelYawTarget = (float)Math.Atan2(localY, localX);
        var gimbalPitchMjTarget = -Math.Asin(Math.Clamp(localZ, -1, 1));
        b.Fold = b.Gimbal.Step(b.Fold, b.WantFold || inTunnel, gimbalRelYawTarget, dt);
        if (b.FoldGeometry is { } geometry)
        {
            // The ideal driver prescribes the collision-safe linkage trajectory directly.
            // Hardware mode above leaves all hinge coordinates to the torque integrator.
            qpos[b.SmallYawQpos] = b.Fold.YawRad;
            qpos[b.FoldPitchQpos] = b.Fold.PitchRad;
            qpos[b.FollowerQpos] = -b.Fold.PitchRad;
            var yaw1 = gimbalRelYawTarget + geometry.YawStandingRad - b.Fold.YawRad;
            qpos[b.GimbalYawQposAdr] += Math.IEEERemainder(yaw1 - qpos[b.GimbalYawQposAdr], Math.Tau);
            qpos[b.GimbalPitchQposAdr] = gimbalPitchMjTarget - b.Fold.PitchRad;
            foreach (var dof in b.FoldDofs) qvel[dof] = 0;
            foreach (var id in b.Actuators) if (id >= 0) ctrl[id] = 0;
        }
        else
        {
            double yawError = Math.IEEERemainder(b.Fold.YawRad - qpos[b.GimbalYawQposAdr], Math.Tau);
            double pitchError = gimbalPitchMjTarget - qpos[b.GimbalPitchQposAdr];
            if (!b.IsSpinning && (turn != 0 || Math.Abs(WrapAngleRad(targetYaw - yaw)) < .001))
            {
                // Counter-rotate the joint on the same step as steering or spin release.
                qpos[b.GimbalYawQposAdr] += yawError;
                qvel[b.GimbalYawDofAdr] = 0;
                ctrl[b.GimbalYawActId] = 0;
            }
            else
                ctrl[b.GimbalYawActId] = Math.Clamp(22 * yawError - 1.6 * (qvel[b.GimbalYawDofAdr] + wzB), -6, 6);
            // Project the base angular velocity onto the pitch hinge after yaw.
            // Damping the relative speed alone pulls the sight along on landing.
            var (sinRelYaw, cosRelYaw) = Math.SinCos(qpos[b.GimbalYawQposAdr]);
            double pitchRate = qvel[b.GimbalPitchDofAdr] + wyB * cosRelYaw - wxB * sinRelYaw;
            ctrl[b.GimbalPitchActId] = Math.Clamp(24 * pitchError - 1.8 * pitchRate, -6, 6);
        }

        // --- 3. VIRTUAL ROLY-POLY UPRIGHT PD STABILIZER ("不倒翁稳立") + YAW SERVO ---
        // Soft enough for 2-8 deg natural bump/landing wobble, strong enough to NEVER tip over even under full-speed wall ramming!
        const double kpRp = 320.0;
        const double kdRp = 36.0;
        const double maxRpTorque = 210.0;
        double tauXBody = Math.Clamp(-kpRp * rollRight - kdRp * wxB, -maxRpTorque, maxRpTorque);
        double tauYBody = Math.Clamp(+kpRp * pitchUp - kdRp * wyB, -maxRpTorque, maxRpTorque);

        double targetWz = b.SpinDirection * effectiveSpinRate;
        double spinAccel = _globalDrive?.DirectControlSpinAccelRadS2 ?? cfg.SpinTopAccelRadS2;
        double maxYawTorque = b.YawInertiaKgM2 * spinAccel * b.PowerControl.EffectiveAccelScale;
        double tauZBody = Math.Clamp(b.YawInertiaKgM2 * (targetWz - wzB) / .012, -maxYawTorque, maxYawTorque);

        if (b.WallGraceSeconds > 0 && tauZBody * targetWz > 0)
            tauZBody *= .12;

        // The direct driver replaces tire friction, not vertical contact or suspension.
        // Request a finite acceleration from the *measured* velocity so a slipping
        // wheel cannot wind up the velocity target and delay the next brake command.
        var mass = b.TotalMassKg;
        double speed = Math.Sqrt(curVx * curVx + curVy * curVy);
        double maxSpeed = effectiveMoveSpeed * b.PowerControl.EffectiveSpeedScale;
        double fxW = mass * ((hasMove ? wishX * maxSpeed : 0.0) - curVx) / .012;
        double fyW = mass * ((hasMove ? wishY * maxSpeed : 0) - curVy) / .012;
        foreach (var normal in b.WallNormals)
        {
            var inward = Math.Min(0, fxW * normal.X + fyW * normal.Y);
            fxW -= inward * normal.X;
            fyW -= inward * normal.Y;
        }

        double moveAccel = _globalDrive?.DirectControlMoveAccelMps2 ?? cfg.AccelMps2;
        double rate = hasMove ? moveAccel : cfg.StopDecelMps2;
        double opposingSpeed = -(wishX * curVx + wishY * curVy);
        if (hasMove && opposingSpeed > 0)
            rate = Math.Min(cfg.ReverseBrakeMps2, Math.Max(moveAccel, opposingSpeed / dt));
        if (!b.IsGrounded) rate = hasMove ? cfg.AirAccelMps2 : 0;
        var maxForce = mass * rate * b.PowerControl.EffectiveAccelScale;
        var commandScale = Math.Min(1, maxForce / Math.Max(1e-6, Math.Sqrt(fxW * fxW + fyW * fyW)));
        fxW *= commandScale;
        fyW *= commandScale;

        // The two game settings specify the available accelerations on standard
        // tires. Use a combined traction ellipse, with lower grip on slippery floors.
        double radius = Math.Max(.05, b.Package.CollisionRadiusM * .78);
        double normalLoad = b.IsGrounded ? mass * 9.81 : 0;
        double moveShare = (fxW * fxW + fyW * fyW) / Math.Max(1e-6, maxForce * maxForce);
        double spinShare = tauZBody * tauZBody / Math.Max(1e-6, maxYawTorque * maxYawTorque);
        double demand = Math.Sqrt(Math.Max(1e-6, moveShare + spinShare));
        double grip = b.IsGrounded ? Math.Min(1, mu / AppSettings.DefaultWheelFriction / demand) : 1;
        fxW *= grip;
        fyW *= grip;
        tauZBody *= grip;
        // Tire slip grows with saturation. At normal grip the direct driver's
        // anti-slip control keeps the tread close to the measured road speed.
        double slip = hasMove ? (1 - grip) * Math.Max(0, maxSpeed - speed) * .15 / (mu + .15) : 0;
        double forceSquared = fxW * fxW + fyW * fyW;
        double tractiveW = Math.Max(0, fxW * curVx + fyW * curVy) + Math.Max(0, tauZBody * wzB);
        // Include the work required to accelerate from rest within this step.
        // Steering remaps the coordinate frame at constant kinetic energy. Only
        // driven spin generates yaw work, never an instantaneous turn divided by dt.
        double rampW = .5 * dt * (forceSquared / mass + tauZBody * tauZBody / b.YawInertiaKgM2);
        // The direct motor model allocates wheel effort across the powered shafts.
        // Resistive loss scales with the sum of squared efforts, not total effort squared.
        double copperW = (.001 * forceSquared + .03 * tauZBody * tauZBody) / b.Wheels.Length;
        double scrubTorque = normalLoad * radius * (.012 + .012 * mu);
        // RM 2027, manufacturing manual §3: only the traction wheels draw
        // from the regulated rail. The five-bar joints lift the body separately.
        double scalePower = b.Energy.StepDirect(tractiveW, b.PowerControl, dt,
            quadraticW: rampW + copperW + Math.Sqrt(forceSquared) * slip, idleW: 5);

        // The applied resistance is overcome by the same tractive effort as inertia
        // and grade. Gravity on ramps is integrated by MuJoCo. Do not bill it twice.
        // Discrete rollers already lose energy at each normal contact handoff.
        // Apply the smooth-tire rolling term only to continuous contact shapes.
        double rollingCoefficient = (b.HasRollerContacts ? 0 : .018) + .016 * mu;
        double rolling = b.IsGrounded ? normalLoad * rollingCoefficient / Math.Max(.12, speed) + 2.15 : 0;
        double scrub = scrubTorque / Math.Max(.4, Math.Abs(wzB)) + .19;
        fxW = fxW * scalePower - rolling * curVx;
        fyW = fyW * scalePower - rolling * curVy;
        tauZBody = tauZBody * scalePower - scrub * wzB;
        // Compensate lever-arm pitch/roll torque from applying horizontal traction at base_link above the wheel contact patch!
        double fxBody = rm[0] * fxW + rm[3] * fyW;
        double fyBody = rm[1] * fxW + rm[4] * fyW;
        tauYBody -= Math.Clamp(fxBody * 0.085, -55.0, 55.0);
        tauXBody += Math.Clamp(fyBody * 0.085, -55.0, 55.0);
        double tauXW = rm[0] * tauXBody + rm[1] * tauYBody + rm[2] * tauZBody;
        double tauYW = rm[3] * tauXBody + rm[4] * tauYBody + rm[5] * tauZBody;
        double tauZW = rm[6] * tauXBody + rm[7] * tauYBody + rm[8] * tauZBody;

        // Crisp zero-skating dead-stop damping when grounded & no input & low speed
        if (b.IsGrounded && !hasMove)
        {
            var actSpd = Math.Sqrt(curVx * curVx + curVy * curVy);
            if (actSpd < 0.08 && Math.Abs(pitchUp) < 0.12 && Math.Abs(rollRight) < 0.12)
            {
                qvel[b.RootDofAdr + 0] *= 0.65;
                qvel[b.RootDofAdr + 1] *= 0.65;
            }
        }

        // Kinematic wheel rotation in direct mode. External torque mode returns
        // above and always integrates the real wheel motors and roller contacts.
        double treadX = curVx + wishX * slip * scalePower;
        double treadY = curVy + wishY * slip * scalePower;
        double bodyFwdVel = treadX * rm[0] + treadY * rm[3];
        double lateral = -treadX * rm[3] + treadY * rm[0];
        double wheelR = Math.Max(0.03, b.Package.WheelRadiusM);
        foreach (var wheel in b.Wheels)
        {
            qvel[wheel.Dof] = (bodyFwdVel * wheel.X + lateral * wheel.Y + wzB * wheel.Rotation) / wheelR;
            ctrl[wheel.Actuator] = 0;
        }

        // --- 5. JUMP IMPULSE (E key, clears 3V3 0.20m highland ledge cleanly!) ---
        if (b.JumpBufferTimer > 0f && (b.IsGrounded || b.CoyoteTimer > 0f))
        {
            var jumpVz = Math.Sqrt(2 * 9.81 * AppSettings.NormalizeJumpHeightM(input.JumpHeightM));
            qvel[b.RootDofAdr + 2] = Math.Max(curVz, jumpVz);
            b.IsGrounded = false;
            b.GroundContactGraceTimer = 0f;
            b.CoyoteTimer = 0f;
            b.JumpBufferTimer = 0f;
            b.JumpLockoutTimer = 0.08f;
        }

        var off = b.BaseBodyId * 6;
        xfrc[off + 0] = fxW;
        xfrc[off + 1] = fyW;
        xfrc[off + 2] = b.IsGrounded ? liftN : 0;
        xfrc[off + 3] = tauXW;
        xfrc[off + 4] = tauYW;
        xfrc[off + 5] = tauZW;
    }

    // Prescribe the heading about world Z. Keep the measured tilt, suspension,
    // vertical speed and position, and let MuJoCo test the whole turning arc.
    private double FollowAim(RobotSlotBinding b, double* qpos, double* qvel, float targetYaw, bool redirect, double mu)
    {
        var q = qpos + b.RootQposAdr + 3;
        double w = q[0], x = q[1], y = q[2], z = q[3];
        double yaw = Math.Atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
        double delta = Math.IEEERemainder(targetYaw - yaw, Math.Tau);
        var vel = qvel + b.RootDofAdr;
        vel[5] = 0;
        if (Math.Abs(delta) < 1e-9) return 0;

        void Rotate(double angle)
        {
            var (s, c) = Math.SinCos(.5 * angle);
            q[0] = c * w - s * z;
            q[1] = c * x - s * y;
            q[2] = c * y + s * x;
            q[3] = c * z + s * w;
        }

        // Sub-millimetre adjustments remain within normal contact compliance.
        if (Math.Abs(delta) < .002)
        {
            Rotate(delta);
        }
        else
        {
            // The empty lab plane needs one update. Else sample the perimeter
            // in arcs of at most 25 mm at the wheel-leg guard's radius.
            var steps = IsInfinite && _activeBySlot.Count == 1 ? 1 : (int)Math.Ceiling(Math.Abs(delta) / .08);
            for (int i = 1; i <= steps; i++)
            {
                Rotate(delta * i / steps);
                MujocoNative.mj_fwdPosition(_model, _data);
                if (!TurnBlocked(b)) continue;
                delta = delta * (i - 1) / steps;
                Rotate(delta);
                MujocoNative.mj_fwdPosition(_model, _data);
                break;
            }
        }

        // A steering input rotates rolling momentum without adding kinetic energy.
        // Low-grip tires retain part of their slip for the traction servo below.
        if (redirect && b.IsGrounded && b.WallGraceSeconds <= 0)
        {
            var (s, c) = Math.SinCos(delta);
            var grip = Math.Min(1, mu / AppSettings.DefaultWheelFriction);
            var vx = vel[0];
            var vy = vel[1];
            vel[0] += grip * (c * vx - s * vy - vx);
            vel[1] += grip * (s * vx + c * vy - vy);
        }
        return delta;
    }

    private bool TurnBlocked(RobotSlotBinding b)
    {
        int count = MujocoNative.ReadInt32(_data, MujocoNative.OffDataNCon);
        var contact = MujocoNative.ReadBytePtr(_data, MujocoNative.OffDataContact);
        var body = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomBodyId);
        for (int i = 0; i < count; i++, contact += MujocoNative.SizeOfContact)
        {
            if (*(double*)(contact + MujocoNative.OffContactDist) >= -.003) continue;
            int g1 = *(int*)(contact + MujocoNative.OffContactGeom1);
            int g2 = *(int*)(contact + MujocoNative.OffContactGeom2);
            bool own1 = g1 >= 0 && b.OwnedBodyIds.Contains(body[g1]);
            bool own2 = g2 >= 0 && b.OwnedBodyIds.Contains(body[g2]);
            if (own1 != own2) return true;
        }
        return false;
    }

    private double ApplySuspension(RobotSlotBinding b, in RobotDriveInput input, double* qpos, double* qvel, double* ctrl, float dt)
    {
        // Inverse kinematics in the sagittal plane. At zero joint angles the
        // wheel centre is 140 mm directly below the hip (robot.xml).
        var previous = b.LegLength;
        var previousRate = b.LegDriveRateMps;
        var target = input.Stance switch
        {
            LegStance.Middle => b.Package.Kinematics.MiddleLengthM,
            LegStance.High => b.Package.Kinematics.HighLengthM,
            LegStance.Low => b.Package.Kinematics.LowLengthM,
            _ => previous
        };
        // Leave enough travel to brake at the same acceleration, including a
        // half-step correction for semi-implicit integration and mid-stroke reversals.
        const double acceleration = 40;
        var dv = acceleration * dt;
        var remaining = target - previous;
        var brakeSpeed = Math.Sqrt(2 * acceleration * Math.Abs(remaining) + dv * dv / 4) - dv / 2;
        var desiredRate = Math.CopySign(Math.Min(1.18, brakeSpeed), remaining);
        var rate = Math.Clamp(desiredRate, previousRate - dv, previousRate + dv);
        var length = Math.Clamp(previous + rate * dt, b.Package.Kinematics.LowLengthM, b.Package.Kinematics.HighLengthM);
        b.LegLength = length;
        b.LegDriveRateMps = (length - previous) / dt;
        var motion = b.Package.Kinematics;
        double thigh = motion.ThighLengthM, calf = motion.CalfLengthM;
        double HipAngle(double distance) => Math.Acos((thigh * thigh + distance * distance - calf * calf) / (2 * thigh * distance));
        double KneeAngle(double distance) => Math.Acos((thigh * thigh + calf * calf - distance * distance) / (2 * thigh * calf));
        var hipAngle = HipAngle(length);
        var hip = hipAngle - HipAngle(motion.LowLengthM);
        var kneeAngle = KneeAngle(length);
        var knee = kneeAngle - KneeAngle(motion.LowLengthM);
        // Half the supported weight acts through each wheel. The knee moment
        // arm is the horizontal projection of the thigh. No load in flight.
        var lever = thigh * Math.Sin(hipAngle);
        const double unsprungMassKg = 1.4; // Wheels and approximately half of each calf.
        var load = b.IsGrounded ? .5 * (b.TotalMassKg - unsprungMassKg) * 9.81 * lever : 0;
        // Damp relative to the moving target. Feed forward the sprung mass's
        // vertical acceleration so rapid stance changes keep the tires loaded.
        var kneeRate = (kneeAngle - KneeAngle(previous)) / dt;
        var hipRate = (hipAngle - HipAngle(previous)) / dt;
        ctrl[b.LeftKneeActId] = Math.Clamp(220 * (knee - qpos[b.LeftKneeQposAdr]) + 14 * (kneeRate - qvel[b.LeftKneeDofAdr]) + load, -40, 40);
        ctrl[b.RightKneeActId] = Math.Clamp(220 * (knee - qpos[b.RightKneeQposAdr]) + 14 * (kneeRate - qvel[b.RightKneeDofAdr]) + load, -40, 40);
        ctrl[b.LeftHipActId] = Math.Clamp(180 * (hip - qpos[b.LeftHipQposAdr]) + 9 * (hipRate - qvel[b.LeftHipDofAdr]), -40, 40);
        ctrl[b.RightHipActId] = Math.Clamp(180 * (hip - qpos[b.RightHipQposAdr]) + 9 * (hipRate - qvel[b.RightHipDofAdr]), -40, 40);
        return (b.TotalMassKg - unsprungMassKg) * (b.LegDriveRateMps - previousRate) / dt;
    }
}
