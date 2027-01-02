import { connect, receive } from './client.mjs';

// A fixture from assets/arenas and assets/robots. Board bindings come from ecu.json.
export const arena = { arenaId: 'lab_flat', profileId: 'wheel_leg', robotId: 3 };

export async function startArena(client) {
  const { match } = await client.call('sim.startArena', arena, 'engine.statePush');
  const self = match.robots.find(robot => robot.robotId === arena.robotId);
  if (match.arenaId !== arena.arenaId || self?.profileId !== arena.profileId)
    throw Error('Unexpected arena binding');
  return match;
}

// Drive one external referee tick. This snapshot is input, not a native referee decision.
export async function syncArena(client, credentials) {
  const match = await startArena(client);
  const observer = await connect(credentials, 'example-observer', false);
  try {
    const updated = {
      ...match, sequence: match.sequence + 1,
      robots: match.robots.map(r => r.robotId === arena.robotId ? { ...r, hp: r.hp - 1 } : r),
    };
    // sim.refereeSync broadcasts to the other clients, without an RPC reply to the sender.
    return await receive(observer.ws, 'referee broadcast', () => {
      client.send('sim.refereeSync', updated);
    }, msg => {
      if (msg.type !== 'engine.statePush' || msg.payload.match?.sequence !== updated.sequence) return;
      const { sequence, robots } = msg.payload.match;
      const { robotId, hp } = robots.find(r => r.robotId === arena.robotId);
      if (hp !== updated.robots.find(r => r.robotId === robotId).hp) throw Error('Snapshot mismatch');
      return { arenaId: match.arenaId, sequence, robotId, hp };
    });
  } finally {
    observer.ws.close();
  }
}

export async function sampleHil(client) {
  if (!client.welcome.capabilities.availableMcuBackends.includes('qemu'))
    throw Error('QEMU unavailable, check runtime/qemu(.exe) or --qemu-dir');

  const match = await startArena(client);
  client.send('sim.refereeSync', match);
  // Present one remote collision proxy before starting the native world (metres, Z up).
  client.send('sim.remotePoses', {
    robots: [{ robotId: 103, position: { x: 4, y: 0, z: 0.25 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }],
  });
  const status = await client.call('mcu.startHil', {
    ...arena, backend: 'qemu', publishHz: 60, gdbEnabled: false,
  }, 'mcu.hilStatus', 30000);
  if (!status.running) throw Error('HIL did not start, see the engine log');
  let failed = false;
  try {
    if (status.backend !== 'qemu' || !status.boards.length || status.activeRemoteCount !== 1)
      throw Error('Expected a live QEMU world with one remote proxy');

    let previous = 0;
    return await receive(client.ws, 'QEMU and physics', () => {
      client.send('mcu.vt13', { mode: 1, mouseX: 2, keys: 0 });
    }, ({ type, payload: pose }) => {
      if (type === 'mcu.hilStatus' && !pose.running) throw Error('HIL stopped before sampling');
      if (type !== 'mcu.hilPose') return;
      const { mcuTimeUs, position, motors, backend, physicsStepMs, circuitBreakerTrips } = pose;
      if (backend !== 'qemu' || !pose.running || !Number.isSafeInteger(mcuTimeUs) ||
          mcuTimeUs % 1000 || mcuTimeUs <= previous || circuitBreakerTrips !== 0)
        throw Error('Invalid MCU clock or physics fault');
      const first = previous === 0;
      previous = mcuTimeUs;
      // Allow factory firmware to boot. Check actual CAN feedback and a completed MuJoCo step.
      if (first || mcuTimeUs < 1300000 || !motors.some(motor => motor.online && motor.feedbackHz > 0)) return;
      const boards = pose.boards.filter(board => board.running && board.uptimeUs > 0);
      if (boards.length !== status.boards.length) throw Error('A firmware board did not advance');
      if (![position.x, position.y, position.z, physicsStepMs].every(Number.isFinite) || physicsStepMs <= 0)
        throw Error('Missing physics sample');
      return {
        backend, mcuTimeUs, position, physicsStepMs,
        runningBoards: boards.length, onlineMotors: motors.filter(m => m.online).length,
      };
    }, 45000);
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    try {
      const stopped = await client.call('mcu.stopHil', {}, 'mcu.hilStatus');
      if (!failed && stopped.running) throw Error('Could not stop HIL');
    } catch (cleanupErr) {
      if (!failed) throw cleanupErr;
    }
  }
}
