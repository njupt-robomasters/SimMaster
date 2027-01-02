'use strict';

const fs = require('node:fs');
const { randomBytes } = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { spawn, spawnSync } = require('node:child_process');
const { engineEnvironment, parseEngineListeningPort } = require('./config.cjs');

const ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 4000;
const MAX_OUTPUT_BUFFER_BYTES = 64 * 1024;

function isChildRunning(proc) {
  return Boolean(proc && proc.exitCode === null && proc.signalCode == null);
}

function isChildAlive(proc) {
  return Boolean(proc && proc.pid && proc.exitCode === null && proc.signalCode == null);
}

function signalPosixProcess(pid, signal) {
  try {
    // Signal the entire process group (Linux & macOS) so child render/qemu/openocd_proxy exit too.
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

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
      '--port', '0',
      '--session-token-stdin',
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
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      engineProcess = child;
      engineEndpoint = makeEngineEndpoint(0, {
        pid: child.pid || null,
        running: true,
        ready: false,
        executable: spec.command,
      });

      if (child.stdin) {
        if (typeof child.stdin.on === 'function') {
          child.stdin.on('error', () => {
            // Ignore EPIPE when child exits before reading the stdin token.
          });
        }
        if (typeof child.stdin.write === 'function') {
          try {
            // Keep stdin open after writing the token line so `--exit-on-stdin-eof` stays armed.
            child.stdin.write(`${token}\n`, 'utf8');
          } catch {
            // Ignore synchronous write error; exit/error listeners handle cleanup.
          }
        }
      }

      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let stdoutBuffer = '';
      let stderrBuffer = '';

      const processStdoutLine = (line) => {
        if (!line.trim()) return;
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
      };

      const processStderrLine = (line) => {
        if (!line.trim()) return;
        log('WARN', `[Engine] ${line}`);
      };

      const appendChunk = (current, text, onLine) => {
        let next = current + text;
        if (next.length > MAX_OUTPUT_BUFFER_BYTES) {
          // Bound memory on pathological unterminated output while preserving recent text.
          const lines = next.split(/\r?\n/);
          const tail = lines.pop() || '';
          for (const line of lines) onLine(line);
          if (tail.length > MAX_OUTPUT_BUFFER_BYTES) {
            onLine(tail.slice(0, MAX_OUTPUT_BUFFER_BYTES));
            return '';
          }
          return tail;
        }
        const lines = next.split(/\r?\n/);
        next = lines.pop() || '';
        for (const line of lines) onLine(line);
        return next;
      };

      const flushOutputBuffers = () => {
        const outTail = stdoutBuffer + stdoutDecoder.end();
        stdoutBuffer = '';
        if (outTail) {
          for (const line of outTail.split(/\r?\n/)) processStdoutLine(line);
        }
        const errTail = stderrBuffer + stderrDecoder.end();
        stderrBuffer = '';
        if (errTail) {
          for (const line of errTail.split(/\r?\n/)) processStderrLine(line);
        }
      };

      child.stdout?.on('data', (chunk) => {
        const text = Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk);
        stdoutBuffer = appendChunk(stdoutBuffer, text, processStdoutLine);
      });
      child.stderr?.on('data', (chunk) => {
        const text = Buffer.isBuffer(chunk) ? stderrDecoder.write(chunk) : String(chunk);
        stderrBuffer = appendChunk(stderrBuffer, text, processStderrLine);
      });
      child.on('exit', (code, signal) => {
        flushOutputBuffers();
        log('INFO', `SimMaster.Engine exited (code=${code}, signal=${signal})`);
        resetChild(child);
      });
      child.on('error', (err) => {
        flushOutputBuffers();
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
    if (!isChildAlive(proc)) return;
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 3000,
        });
      } else {
        signalPosixProcess(pid, force ? 'SIGKILL' : 'SIGTERM');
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

    if (isChildRunning(proc)) {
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
        if (!done && process.platform !== 'win32' && isChildAlive(proc)) {
          if (!signalPosixProcess(proc.pid, 'SIGTERM')) {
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
