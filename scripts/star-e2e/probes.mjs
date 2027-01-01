// These functions run in temporary Chrome profiles through CDP, never in shipped code.
export function configure(urls) {
  const relays = urls.map((url, i) => ({ id: 'local' + i, kind: 'mqtt', url, enabled: true }));
  localStorage.setItem('simmaster.relays.v1', JSON.stringify(relays));
  localStorage.setItem('simmaster.language', 'zh-CN');
  localStorage.setItem('simmaster.prefs.v1', JSON.stringify({
    ...JSON.parse(localStorage.getItem('simmaster.prefs.v1') ?? '{}'), version: 1, language: 'zh-CN',
    renderQuality: { preset: 'low', maxFps: 60, msaa: false, shadows: false, bloom: false, planarReflections: false } }));

  // Headless Chrome cannot provide desktop pointer lock. Exercise the app's built-in capture path.
  Object.defineProperty(Element.prototype, 'requestPointerLock', { value: undefined });
  const probe = window.probe = {
    cut: false, muteIncoming: false, dropped: 0, rtc: [], channels: new Set(), messages: {}, notices: [],
    shots: 0, impacts: 0, fireReports: 0, hits: 0, frames: [], capture: false, throttle: false,
  };
  const track = ch => {
    probe.channels.add(ch);
    ch.addEventListener('close', () => probe.channels.delete(ch));
    ch.addEventListener('message', e => {
      if (probe.cut || probe.muteIncoming) { e.stopImmediatePropagation(); probe.dropped++; }
    }, true);
    return ch;
  };
  const nativeSend = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function (bytes) {
    if (probe.cut) { probe.dropped++; return; }
    const stats = probe.messages[this.label] ??= { count: 0, maxBytes: 0 };
    stats.count++;
    stats.maxBytes = Math.max(stats.maxBytes, bytes.byteLength ?? bytes.size ?? bytes.length);
    return nativeSend.call(this, bytes);
  };
  // LAN-only test: keep native PCs, ICE, DTLS, SCTP and all four channels; omit external ICE servers.
  window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
    construct(Native, [config]) {
      const entry = { policy: config?.iceTransportPolicy, servers: config?.iceServers?.length };
      probe.rtc.push(entry);
      const pc = new Native({ ...config, iceServers: [] });
      const create = pc.createDataChannel.bind(pc);
      pc.createDataChannel = (...args) => {
        if (args[0] !== 'stun-probe') return track(create(...args));
        probe.rtc = probe.rtc.filter(peer => peer !== entry);
        return create(...args);
      };
      pc.addEventListener('datachannel', e => track(e.channel), true);
      return pc;
    },
  });
  const fetch = window.fetch.bind(window);
  window.fetch = (target, options) => {
    const url = new URL(target?.url ?? target, location.href);
    if (url.pathname === '/api/turn-credentials') return Promise.resolve(Response.json({ iceServers: [] }));
    // Only the native scenario can grant access to its own temporary engine.
    if (url.hostname === '127.0.0.1' && url.port !== location.port && url.port !== probe.enginePort) {
      return Promise.reject(new TypeError('Offline'));
    }
    return fetch(target, options);
  };
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = callback => {
    if (!probe.throttle) return raf(callback);
    const start = performance.now();
    function next(time) {
      if (probe.throttle && time - start < 120) raf(next);
      else callback(time);
    }
    return raf(next);
  };
}

export async function observe() {
  // The production App chunk shares the store and runtime with lazy-loaded screens.
  const app = performance.getEntriesByType('resource').find(e => /\/App-[^/]+\.js$/.test(e.name));
  if (!app) throw Error('Missing production App bundle');
  const values = Object.values(await import(app.name));
  const store = values.find(v => typeof v?.getState === 'function' && v?.setState && v.getState()?.commands);
  const runtime = values.find(v => v?.multiplayer && v?.session);
  if (!store || !runtime) throw Error('Missing shared runtime or store in App bundle');
  const { multiplayer: mp, session } = runtime;
  const { probe } = window;
  probe.connectEngine = port => {
    probe.enginePort = String(port);
    return runtime.localEngine.connectToPort(port).then(() => runtime.localEngine.isConnected());
  };
  const state = () => store.getState(), room = () => mp.getSnapshot(), match = () => session.getLatestMatchSnapshot();
  Object.assign(window, { state, room, match, mp, session, cmd: state().commands,
    pilot: () => room().members.find(m => m.uid === state().identity.publicPlayerId),
    robots: () => session.getLatestRenderFrame().robots,
    robot: id => match().robots.find(r => r.robotId === id),
    openChannels: () => [...probe.channels].filter(c => c.readyState === 'open').length,
  });
  state().setLanguage('zh-CN');
  let previous = '';
  mp.subscribe(s => {
    const info = { host: s.hostUid, epoch: s.epoch, notice: s.connectionNotice,
      members: s.members.map(m => [m.uid, m.robotId, m.isOnline]) };
    const current = JSON.stringify(info);
    if (current !== previous) probe.notices.push({ at: Date.now(), ...info });
    previous = current;
  });
  session.subscribeShotFired(() => probe.shots++);
  session.subscribeArmorHit(() => probe.impacts++);
  mp.onEnvelope((uid, ch, envelope) => {
    if (envelope.fireShot) probe.fireReports++;
    if (envelope.hitReport) probe.hits++;
  });
  session.subscribeStepFrame(() => {
    if (!probe.capture) return;
    const poses = robots().map(({ robotId, position: p, orientation: q }) =>
      [robotId, p.x, p.y, p.z, Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z))]);
    probe.frames.push([performance.now(), poses]);
  });
  return true;
}
