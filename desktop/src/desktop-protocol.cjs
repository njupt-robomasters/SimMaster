'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseDeepLinkUrl } = require('./config.cjs');

const PROTOCOL_SCHEME = 'simmaster';

function protocolRegistrationError() {
  if (process.platform !== 'linux') return 'The OS declined the protocol handler.';
  const desktop = path.basename(process.env.CHROME_DESKTOP || '');
  const apps = [
    process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
    ...(process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(':'),
  ];
  if (!desktop || !apps.some(dir => fs.existsSync(path.join(dir, 'applications', desktop)))) {
    return 'Linux desktop entry not found: ' + (desktop || 'CHROME_DESKTOP unset');
  }
  return 'Linux declined the scheme handler for ' + desktop + '. Check xdg-settings and session permissions.';
}

function createDesktopProtocol({ app, initialLinks, deliver, focus, log }) {
  const isMac = process.platform === 'darwin';
  const pendingDeepLinks = [];
  let protocolStatus = {
    scheme: PROTOCOL_SCHEME,
    registered: false,
    platform: process.platform,
    supported: !isMac,
    error: null,
  };

  // Collect initial deep links passed via CLI (cold-start `simmaster://launch` opens home menu directly)
  for (const rawLink of initialLinks) {
    const parsed = parseDeepLinkUrl(rawLink);
    if (parsed && parsed.action !== 'launch') {
      pendingDeepLinks.push(parsed);
    }
  }

  function register() {
    if (isMac) {
      // macOS protocol registration is configured through app bundle CFBundleURLTypes
      protocolStatus = {
        scheme: PROTOCOL_SCHEME,
        registered: false,
        platform: process.platform,
        supported: false,
        error: 'macOS handler uses bundle Info.plist registration.',
      };
      return protocolStatus;
    }
    try {
      let ok = false;
      if (process.defaultApp && process.argv.length >= 2) {
        ok = app.setAsDefaultProtocolClient(PROTOCOL_SCHEME, process.execPath, [
          path.resolve(process.argv[1]),
        ]);
      } else {
        ok = app.setAsDefaultProtocolClient(PROTOCOL_SCHEME);
      }
      protocolStatus = {
        scheme: PROTOCOL_SCHEME,
        registered: ok,
        platform: process.platform,
        supported: true,
        error: ok ? null : protocolRegistrationError(),
      };
      log(ok ? 'INFO' : 'WARN', `Protocol ${PROTOCOL_SCHEME}:// registration: ${ok}` +
        (ok ? '' : ' (' + protocolStatus.error + ')'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      protocolStatus = {
        scheme: PROTOCOL_SCHEME,
        registered: false,
        platform: process.platform,
        supported: true,
        error: msg,
      };
      log('WARN', `Protocol registration error: ${msg}`);
    }
    return protocolStatus;
  }

  function receive(raw) {
    const parsed = parseDeepLinkUrl(raw);
    if (!parsed) return false;
    if (parsed.action === 'launch') {
      focus();
    } else if (!deliver(parsed)) {
      pendingDeepLinks.push(parsed);
    }
    return true;
  }

  function flush() {
    while (pendingDeepLinks.length && deliver(pendingDeepLinks[0])) pendingDeepLinks.shift();
  }

  return {
    register,
    receive,
    flush,
    get status() { return protocolStatus; },
  };
}

module.exports = { createDesktopProtocol };
