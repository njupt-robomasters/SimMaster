'use strict';

const fs = require('node:fs');
const { randomBytes } = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { engineEnvironment, parseEngineListeningPort } = require('./config.cjs');

const ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 4000;

function makeEngineEndpoint(port, overrides = {}) {
  return {
    host: '127.0.0.1',
    port,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    healthUrl: `http://127.0.0.1:${port}/health`,
    pid: null,
    running: false,
    ready: false,
    executable: null,
    ...overrides,
  };
}

function detectHostRid() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'win32') return `windows-${arch}`;
  if (process.platform === 'darwin') return `macos-${arch}`;
  return `linux-${arch}`;
}

function resolveEngineLaunchSpec({ enginePath, isPackaged, roots }) {
  const { repoRoot, resourcesPath } = roots;
  const hostRid = detectHostRid();
  const exeName = process.platform === 'win32' ? 'SimMaster.Engine.exe' : 'SimMaster.Engine';

  const command = enginePath || (isPackaged
    ? path.join(resourcesPath, 'engine', exeName)
    : path.join(repoRoot, 'build', hostRid, 'engine', 'engine', exeName));
  return fs.existsSync(command) ? { command, cwd: path.dirname(command) } : null;
}

function requestCacheClear(engineEndpoint, timeoutMs = 6000) {
  const port = engineEndpoint && Number(engineEndpoint.port);
  if (!Number.isInteger(port) || port <= 0 || (!engineEndpoint.ready || !engineEndpoint.token)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/cache/clear',
        headers: { Authorization: `Bearer ${engineEndpoint.token}` },
        method: 'POST',
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              finish(JSON.parse(body));
              return;
            } catch {
              finish(null);
              return;
            }
          }
          finish(null);
        });
      },
    );
    req.on('timeout', () => {
      try {
        req.destroy();
      } catch {
        // Ignore destroy errors
      }
      finish(null);
    });
    req.on('error', () => finish(null));
    req.end();
  });
}

// Each launch owns its secret and stdout buffer. Late events from a retired
// child must never replace a newer endpoint or notify the renderer.
function createEmbeddedEngine({
  cli, isPackaged, roots, configDir, logDir, cacheDir, log, notify, spawnImpl = spawn,
}) {
  let engineProcess = null;
  let engineEndpoint = makeEngineEndpoint(0);

  function resetChild(child) {
    if (engineProcess !== child) return;
    engineProcess = null;
    engineEndpoint = makeEngineEndpoint(0);
    notify(engineEndpoint);
  }

  function start() {
    if (cli.noEngine || engineProcess) return;
    const spec = resolveEngineLaunchSpec({ enginePath: cli.enginePath, isPackaged, roots });
    if (!spec) {
      log('INFO', 'SimMaster.Engine binary not found; running in standalone Web/Hybrid mode.');
      return;
    }

    const { resourcesPath } = roots;
    const token = randomBytes(32).toString('hex');
    const childArgs = [
      '--port', '0', '--session-token', token,
      '--exit-on-stdin-eof',
      '--config-dir', configDir,
      '--log-dir', logDir,
      '--cache-dir', cacheDir,
    ];
    const assets = isPackaged
      ? path.join(resourcesPath, 'app', 'web', 'assets')
      : path.join(roots.repoRoot, 'assets');
    childArgs.push('--assets-dir', assets);
    try {
      log('INFO', `Spawning SimMaster.Engine: ${spec.command} (private endpoint)`);
      const child = spawnImpl(spec.command, childArgs, {
        cwd: spec.cwd,
        env: engineEnvironment(process.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform === 'linux',
        windowsHide: true,
      });
      engineProcess = child;
      engineEndpoint = makeEngineEndpoint(0, {
        pid: child.pid || null,
        running: true,
        ready: false,
        executable: spec.command,
      });

      let stdoutBuffer = '';
      child.stdout?.on('data', (chunk) => {
        const text = String(chunk);
        stdoutBuffer += text;
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          log('INFO', `[Engine] ${line}`);
          const boundPort = parseEngineListeningPort(line);
          if (boundPort !== null && engineProcess === child) {
            engineEndpoint = makeEngineEndpoint(boundPort, {
              token,
              pid: child.pid || null,
              running: true,
              ready: true,
              executable: spec.command,
            });
            notify(engineEndpoint);
          }
        }
      });
      child.stderr?.on('data', (chunk) => {
        log('WARN', `[Engine] ${String(chunk).trimEnd()}`);
      });
      child.on('exit', (code, signal) => {
        log('INFO', `SimMaster.Engine exited (code=${code}, signal=${signal})`);
        resetChild(child);
      });
      child.on('error', (err) => {
        log('ERROR', `SimMaster.Engine spawn error: ${err.message}`);
        resetChild(child);
      });
    } catch (err) {
      log('ERROR', `Failed to launch SimMaster.Engine: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function killEngineProcessSync(proc, { force = false } = {}) {
    if (!proc) return;
    const pid = proc.pid;
    try {
      proc.stdin?.end();
    } catch {
      // Ignore closed pipe
    }
    if (!pid || proc.exitCode !== null) return;
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 3000,
        });
      } else {
        if (process.platform === 'linux' && force) {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // Already exited
            }
          }
        } else {
          try {
            process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
          } catch {
            // Already exited
          }
        }
      }
    } catch (err) {
      log('WARN', `Engine cleanup error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function stopSync() {
    if (!engineProcess) return;
    const proc = engineProcess;
    engineProcess = null;
    killEngineProcessSync(proc, { force: false });
    engineEndpoint = makeEngineEndpoint(0);
  }

  async function stopGracefully(timeoutMs = ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS) {
    const proc = engineProcess;
    if (!proc) return;
    engineProcess = null;

    if (proc.exitCode === null) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          killEngineProcessSync(proc, { force: true });
          finish();
        }, timeoutMs);
        proc.once('exit', finish);
        try {
          proc.stdin?.end();
        } catch {
          // Ignore closed pipe
        }
        if (process.platform !== 'win32' && proc.pid) {
          try {
            process.kill(proc.pid, 'SIGTERM');
          } catch {
            finish();
          }
        }
      });
    }
    engineEndpoint = makeEngineEndpoint(0);
  }

  return {
    start,
    stopSync,
    stopGracefully,
    clearCache: () => requestCacheClear(engineEndpoint),
    get endpoint() { return engineEndpoint; },
    get running() { return engineProcess !== null; },
  };
}

module.exports = { createEmbeddedEngine };
