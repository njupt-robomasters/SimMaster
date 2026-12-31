// Engine fixtures use the OS-assigned loopback port, never a pre-reserved one.
import { setTimeout as delay } from 'node:timers/promises';
import { launch } from './mcu-lab.mjs';

export function launchEngine(file, args, { startupTimeout = 20000, ...options }) {
  const listening = Promise.withResolvers();
  const server = launch(file, args, {
    ...options,
    onText(text) {
      const match = text.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) listening.resolve(Number(match[1]));
    },
  });
  const ready = Promise.race([
    listening.promise,
    server.done.then(() => { throw Error('Engine exited before announcing its port'); }),
    delay(startupTimeout, null, { ref: false }),
  ]).then(port => {
    if (!port) throw Error('Engine did not announce a loopback port');
    return { base: 'http://127.0.0.1:' + port, port, wsUrl: 'ws://127.0.0.1:' + port + '/ws' };
  });
  return { ...server, ready };
}
