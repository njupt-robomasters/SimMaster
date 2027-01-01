import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { full, small, setup, members, stable, seat, cleanHistory, noBlocking, ready } from './room.mjs';

async function clickFire(page, duration) {
  await page.mouse('mousePressed', 'left', 1);
  await wait(duration);
  await page.mouse('mouseReleased', 'left', 0);
}

function verifyTrack(frames, id, viewer) {
  let meters = 0, radians = 0, peak = 0, before;
  const steps = [];
  for (const [time, robots] of frames) {
    const pose = robots.find(([robotId]) => id === robotId);
    assert.ok(pose?.every(Number.isFinite), viewer + ' lost robot ' + id);
    const [,x,y,z,yaw] = pose;
    if (before) {
      const delta = Math.hypot(x-before.x, y-before.y);
      const angle = yaw - before.yaw;
      meters += delta;
      radians += Math.abs(Math.atan2(Math.sin(angle),Math.cos(angle)));
      peak = Math.max(peak, delta);
      steps.push(delta);
      // At 3.5 m/s, allow an extra network frame and some collision correction.
      assert.ok(delta <= 0.24 + 0.009*(time-before.time),
        `${viewer}: robot ${id} jumped ${delta}m in ${time-before.time}ms`);
    }
    before = { time, x, y, z, yaw };
  }
  assert.ok(meters > 0.12 && radians > 0.4, `${viewer}: robot ${id} moved ${meters}m, ${radians}rad`);
  return { id, meters, radians, peakStepM: peak, p99StepM: steps.sort((a,b)=>a-b)[Math.floor(steps.length * .99)] };
}

/** Real keyboard and mouse input; record every render-state sample from every client. */
export async function drive(ctx, players, seats, duration = 20000) {
  const all = fn => Promise.all(players.map(fn));
  const arena = await players[0].eval('room().arenaId');
  await cleanHistory(players);
  const counts = await all(async p => {
    await p.until(`session.getPerformanceStats().engineBackend === 'mujoco-wasm' && state().cameraMode <= 2`);
    await clickFire(p, 25); // First left press acquires mouse capture.
    return p.eval('probe.frames.length=0;probe.capture=true;probe.shots');
  });
  const start = Date.now();
  const keys = (code, down) => all(p => p.key(code, down));
  let cycle = 0;
  while (Date.now() - start < duration) {
    const key = cycle % 2 ? 'KeyS' : 'KeyW';
    await keys(key, true);
    await wait(310);
    await keys('ShiftLeft', true);
    await all(p => clickFire(p, 110));
    await wait(290);
    await keys(key, false);
    await wait(210);
    await keys('ShiftLeft', false);
    await wait(270);
    cycle++;
  }
  await all(p => p.eval('probe.capture=false'));
  const metrics = await all(async (p,i) => {
    const { frames, shots } = await p.eval('({frames:probe.frames,shots:probe.shots})');
    writeFileSync(join(ctx.dir, p.name + '-' + arena + '-motion.json'), JSON.stringify(frames));
    assert.ok(shots > counts[i], p.name + ' did not fire');
    assert.ok(frames.length >= duration/120, p.name + ' not rendering');
    const maxGap = Math.max(...frames.slice(1).map(([at],j) => at-frames[j][0]));
    const fps = 1000*(frames.length-1)/(frames.at(-1)[0]-frames[0][0]);
    assert.ok(maxGap < 900, p.name + ' stopped updating, gap ' + maxGap);
    assert.ok(frames.every(([, poses]) => poses.length === seats.length), p.name + ' ghost robot');
    await p.shot(arena + '-after-motion');
    return { viewer: p.name, fps, maxGap, shots: shots-counts[i], tracks: seats.map(id => verifyTrack(frames,id,p.name)) };
  });
  await noBlocking(players);
  await stable(players, seats);
  ctx.record(arena + 'Motion', metrics);
}

async function duel(ctx) {
  const [owner, guest] = ctx.players;
  // Repeat the single-shot regression fixture in real MuJoCo workers. Only placement and
  // dispersion are initial conditions. Both clients run production aim, ballistics and hit logic.
  // Keep the 2.2 m separation on open ground. The blue highland retaining wall
  // can lift the shooter onto the ledge before the first aim request.
  const y = -2.4;
  const placements = [[owner, 3, -7.8, 0], [guest, 103, -5.6, Math.PI]];
  for (const [p,id,x,yaw] of placements) {
    await p.eval(`session.setRobotParameters({dispersionDistanceM:0,projectileSpeedRangeMps:0,
      autoAimMode:'enemy',directControlFireRateHz:2});
      session.getPhysicsBridge().placeRobotAtSpawn(${id},{position:{x:${x},y:${y},z:0},yawRad:${yaw}});
      session.getPhysicsBridge().setGimbalAngles(${id},${yaw},0)`);
  }
  await wait(2900); // Let the base defense buff expire.
  const settled = await Promise.all(ctx.players.map(async p => ({
    viewer: p.name,
    poses: await p.eval('robots().filter(r => [3,103].includes(r.robotId)).map(r => ({id:r.robotId, ...r.position}))'),
  })));
  ctx.record('duelSpawn', settled);
  for (const { viewer, poses } of settled) {
    for (const [,id,x] of placements) {
      const pose = poses.find(r => r.id === id);
      assert.ok(pose && Math.hypot(pose.x-x, pose.y-y) < 0.05,
        `${viewer}: robot ${id} moved off the duel mark before aiming`);
    }
    assert.ok(Math.abs(poses[0].z - poses[1].z) < 0.05, viewer + ': duel robots on different levels');
  }
  await guest.eval('session.setAutoAimToggle(true)');
  // Acquiring a target precedes gimbal alignment and ballistic permission.
  const onTarget = `(() => {
    const aim = session.getAutoAimTelemetry();
    return aim.lockedTargetId === 3 && aim.firePermitted;
  })()`;
  await guest.until(onTarget, 4000);
  const hp = await owner.eval('robot(3).hp');
  const sent = await guest.eval('probe.shots');
  const echoes = await guest.eval('probe.fireReports');
  const received = await owner.eval('probe.fireReports');
  const ammo = await owner.eval(`probe.peakHeat=0; probe.sampleHeat=session.subscribeStepFrame(() => {
    probe.peakHeat=Math.max(probe.peakHeat,robot(103).currentHeat)
  }); robot(103).ammoRemaining`);
  const fired = await owner.eval(`session.getRefereeEngine().getTeamInternalStats('blue').ammoFired`);
  // One press may acquire pointer capture. Only try another when no shot has been emitted.
  await clickFire(guest, 150);
  await wait(120);
  if (await guest.eval('probe.shots') === sent) {
    await guest.until(onTarget, 4000);
    await clickFire(guest, 150);
  }
  await guest.eval('session.setAutoAimToggle(false)');
  await guest.until('probe.shots === ' + (sent+1));
  await owner.until('probe.fireReports === ' + (received+1));
  await Promise.all(ctx.players.map(p => p.until(`robot(3).hp === ${hp-20}`, 2400)));
  await wait(400);
  const damage = await Promise.all(ctx.players.map(async p => hp - await p.eval('robot(3).hp')));
  assert.deepEqual(damage, ctx.players.map(() => 20));
  const charged = await owner.eval(`session.getRefereeEngine().getTeamInternalStats('blue').ammoFired`) - fired;
  assert.equal(charged, 1);
  const heat = await owner.eval('probe.sampleHeat(); probe.peakHeat');
  assert.ok(heat > 0 && heat <= 10, 'One shot must add heat exactly once');
  assert.equal(await owner.eval('robot(103).ammoRemaining'), ammo, 'Warm-up ammo changed');
  assert.equal(await guest.eval('probe.fireReports'), echoes, 'Echo to shooter');
  ctx.record('duel', { damage, charged, heat, warmupAmmo: ammo });
  await guest.shot('single-hit');
}

export async function game(ctx) {
  const { players } = ctx;
  const [a,b] = players;
  const seats = players.length === 3 ? [3,103,1] : [3,103];
  await setup(ctx, seats);
  await members(ctx, a, b);
  await seat(b, 104);
  await stable(players, seats.map(id => id === 103 ? 104 : id));
  await seat(b, 103);
  await stable(players, seats);
  const referee = async (action, stage) => {
    await a.eval(`cmd.applyRefereeCommand('${action}')`);
    await Promise.all(players.map(p => p.until('match().stage === ' + stage)));
  };
  await duel(ctx);
  await referee('reset',0);
  await wait(900);
  for (const arena of [full, small]) {
    if (arena !== full) {
      await a.eval(`mp.updateArena('${arena}')`);
      await Promise.all(players.map(p => p.until(`room().arenaId === '${arena}' && state().arenaId === '${arena}' &&
        session.getArenaId() === '${arena}' && ${ready}`, 28000)));
      await stable(players, seats);
      await wait(900);
      await a.shot(arena + '-arrival');
    }
    await drive(ctx, players, seats);
    await referee('start-running', 4);
    await wait(900);
    await b.shot(arena + '-running');
    await referee('reset', 0);
    await stable(players, seats);
  }
  const packets = await a.eval('probe.messages');
  for (const ch of ['ch0', 'ch1', 'ch2']) assert.ok(packets[ch].maxBytes <= 1100, ch + ' exceeded the MTU budget');
  if (players.length === 2) assert.ok(packets.ch1.maxBytes < 600, 'Two-player Ch1 exceeded its budget');
  ctx.record('hostPackets', packets);
}
