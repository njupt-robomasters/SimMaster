import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, mkdtempSync, openSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const executable = [
  process.env.CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
].find(file => file && existsSync(file));

/** Independent Chrome per player. DevTools uses pipes, with a separate target for each tab. */
export function launch(dir, player, errors, { phone = false } = {}) {
  if (!executable) throw Error('Chrome not found. Set CHROME_BIN.');
  const profile = mkdtempSync(join(dir, player + '-profile-'));
  const args = [
    '--user-data-dir=' + profile, '--headless=new', '--mute-audio', '--no-first-run',
    '--no-default-browser-check', '--no-proxy-server', '--disable-default-apps',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--disable-extensions', '--disable-breakpad', '--disable-crash-reporter',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', '--remote-debugging-pipe',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    '--disable-features=WebRtcHideLocalIpsWithMdns', '--enable-gpu', '--enable-webgl', '--ignore-gpu-blocklist',
    '--lang=zh-CN', '--window-size=1366,768', 'about:blank',
  ];
  // Chrome helpers may inherit stderr and outlive the browser process. A direct file
  // descriptor keeps them from retaining a pipe on the test runner's event loop.
  const log = openSync(join(dir, player + '.log'), 'w');
  let child;
  try {
    child = spawn(executable, args, {
      cwd: dir, env: { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir },
      windowsHide: true, detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', log, 'pipe', 'pipe'],
    });
  } finally { closeSync(log); }
  const requests = new Map(), labels = new Map();
  let id = 0, buffer = '', stopped = false;
  function send(method, params, sessionId) {
    if (stopped) return Promise.reject(Error(player + ' is closed'));
    const token = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        requests.delete(token);
        reject(Error(player + ' timed out in ' + method));
      }, 30000);
      requests.set(token, msg => {
        clearTimeout(timer);
        if (msg.error) reject(Error(method + ' ' + msg.error.message));
        else resolve(msg.result);
      });
      child.stdio[3].write(JSON.stringify({ method, params, sessionId, id: token }) + '\0');
    });
  }
  function receive({ id, result, error, method, sessionId, params: p }) {
    if (id) {
      requests.get(id)?.({ result, error });
      requests.delete(id);
      return;
    }
    const note = message => errors.push({ page: labels.get(sessionId) ?? player, message });
    if (method === 'Runtime.exceptionThrown') note(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text);
    if (method === 'Runtime.consoleAPICalled' && p.type === 'error') note(p.args.map(a => a.value ?? a.description).join(' '));
    if (method === 'Network.responseReceived' && p.response.status >= 400) note(p.response.status + ' ' + p.response.url);
    if (method === 'Network.webSocketCreated' && new URL(p.url).hostname !== '127.0.0.1') note('Unexpected socket ' + p.url);
    if (method === 'Page.javascriptDialogOpening') {
      if (p.type !== 'beforeunload') note('Unexpected dialog ' + p.type);
      send('Page.handleJavaScriptDialog', { accept: true }, sessionId).catch(() => {});
    }
  }
  child.stdio[4].setEncoding('utf8').on('data', part => {
    buffer += part;
    let idx;
    while ((idx = buffer.indexOf('\0')) >= 0) {
      receive(JSON.parse(buffer.slice(0, idx)));
      buffer = buffer.slice(idx + 1);
    }
  });
  const kill = () => {
    if (!child.pid || stopped) return;
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
      if (result.status !== 0) child.kill('SIGKILL');
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    }
  };
  process.once('exit', kill);
  child.stdio[3].on('error', () => kill());
  child.stdio[4].on('error', () => kill());
  const onExit = () => {
    stopped = true;
    process.off('exit', kill);
    child.stdio[3].destroy();
    child.stdio[4].destroy();
    for (const cb of requests.values()) cb({ error: { message: 'Chrome exited' } });
    requests.clear();
  };
  child.once('exit', onExit);
  child.once('error', e => {
    errors.push({ page: player, message: e.message });
    if (!child.pid) onExit();
  });
  return {
    pid: child.pid,
    async page(name = player) {
      await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir });
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      labels.set(sessionId, name);
      const command = (method, params = {}) => send(method, params, sessionId);
      for (const domain of ['Runtime', 'Page', 'Network']) await command(domain + '.enable');
      await command('Emulation.setDeviceMetricsOverride', phone ? {
        width: 844, height: 390, deviceScaleFactor: 2, mobile: true,
        screenWidth: 844, screenHeight: 390, screenOrientation: { type: 'landscapePrimary', angle: 90 },
      } : { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
      if (phone) await command('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await command('Emulation.setLocaleOverride', { locale: 'zh-CN' });
      await command('Emulation.setFocusEmulationEnabled', { enabled: true });
      const evaluate = async expression => {
        const r = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
        if (r.exceptionDetails) throw Error(name + ' ' + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
        return r.result.value;
      };
      const until = async (condition, budget = 12000, interval = 35, navigating = false) => {
        const end = Date.now() + budget;
        do {
          const result = await evaluate(condition).catch(error => {
            if (!navigating || !/Inspected target navigated|Execution context was destroyed|Cannot find context/.test(error.message)) throw error;
          });
          if (result) return result;
          await wait(interval);
        } while (Date.now() < end);
        const text = await evaluate('document.body.innerText.slice(0, 500)');
        throw Error(name + ' timeout ' + condition + '\n' + text);
      };
      const mouse = (type, button, buttons, point = { x: 683, y: 384 }) =>
        command('Input.dispatchMouseEvent', { type, button, buttons, clickCount: 1, ...point });
      const click = async (selector, hover = false) => {
        const xy = await until(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el || el.disabled) return false;
          el.scrollIntoView({block:'nearest'});
          const b = el.getBoundingClientRect(), x = b.x+b.width/2, y = b.y+b.height/2;
          return el.contains(document.elementFromPoint(x,y)) && {x,y};
        })()`, 5000);
        await mouse('mouseMoved', 'none', 0, xy);
        if (hover) return wait(280);
        await mouse('mousePressed', 'left', 1, xy);
        await mouse('mouseReleased', 'left', 0, xy);
      };
      return {
        name, command, eval: evaluate, until, mouse, click,
        async fill(selector, text) {
          await click(selector);
          await evaluate('document.activeElement.select()');
          if (text) await command('Input.insertText', { text });
          else {
            for (const type of ['keyDown', 'keyUp'])
              await command('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
          }
          await until(`document.querySelector(${JSON.stringify(selector)}).value === ${JSON.stringify(text)}`);
        },
        async key(code, pressed) {
          const key = code === 'ShiftLeft' ? 'Shift' :
            ['Escape', 'Enter', 'F1', 'Tab'].includes(code) ? code : code.slice(-1).toLowerCase();
          const windowsVirtualKeyCode = { ShiftLeft: 16, Escape: 27, F1: 112, Enter: 13, Tab: 9 }[code] ?? code.slice(-1).charCodeAt(0);
          for (const down of pressed === undefined ? [true, false] : [pressed]) {
            await command('Input.dispatchKeyEvent', { type: down ? 'rawKeyDown' : 'keyUp', key, code, windowsVirtualKeyCode });
          }
        },
        async shot(label) {
          const { data } = await command('Page.captureScreenshot', { format: 'png', fromSurface: true });
          const path = join(dir, name + '-' + label + '.png');
          await writeFile(path, Buffer.from(data, 'base64'));
          return path;
        },
        close: () => send('Target.closeTarget', { targetId }),
      };
    },
    async close() {
      if (!stopped) {
        const exit = once(child, 'exit');
        const timer = setTimeout(kill, 3000);
        send('Browser.close', {}).catch(() => {});
        await exit;
        clearTimeout(timer);
      }
      await rm(profile, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
