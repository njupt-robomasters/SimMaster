import assert from 'node:assert/strict';

const menu = 'nav[aria-label="Main Menu"]';
const openEngine = menu + ' [data-desktop-action="wakeup"]';
const dialog = '[data-desktop-handoff-overlay="not-installed-fallback"]';
const action = name => dialog + ' [data-handoff-action="' + name + '"]';
const network = '[data-system-tab-panel="network"]';
const allRelays = network + ' [data-test-all-relays-btn]';
const testRelay = i => network + ' [data-relay-row="local' + i + '"] [data-test-relay-btn]';

// Measure the rendered, hit-testable controls without activating downloads or clearing logs.
async function controls(page, selectors) {
  const result = await page.eval(`Object.fromEntries(Object.entries(${JSON.stringify(selectors)}).map(([id, selector]) => {
    const el = document.querySelector(selector);
    if (!el) return [id, null];
    const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
    const hit = document.elementFromPoint(left + width / 2, top + height / 2);
    return [id, {
      text: el.innerText.trim(), type: el.type, left, right, centerY: top + height / 2,
      visible: el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
        width > 0 && height > 0 && left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight,
      accessible: el.matches('button, a[href], input, summary') && el.contains(hit) &&
        !el.disabled && el.getAttribute('aria-disabled') !== 'true',
    }];
  }))`);
  for (const [id, el] of Object.entries(result)) {
    assert.ok(el?.visible && el.accessible, `Missing, clipped or blocked: ${selectors[id]} ${JSON.stringify(el)}`);
  }
  return result;
}

async function runtimeLogs(ctx, page) {
  const settings = await page.until(`(() => {
    const buttons = [...document.querySelectorAll('${menu} > button')];
    const index = buttons.findIndex(b => b.innerText.includes('系统设置'));
    return index >= 0 && '${menu} > button:nth-of-type(' + (index + 1) + ')';
  })()`);
  await page.click(settings);
  const bar = '[data-system-runtime-logs] [data-log-actions]';
  await page.click(bar, true);
  const buttons = await controls(page, {
    export: bar + ' [data-export-logs-btn]', clear: bar + ' [data-clear-logs-btn]',
  });
  const layout = await page.eval(`(() => {
    const row = document.querySelector('${bar}');
    const card = row.closest('[data-system-runtime-logs]');
    const style = getComputedStyle(card);
    return {
      count: row.querySelectorAll('button').length, justify: getComputedStyle(row).justifyContent,
      right: card.getBoundingClientRect().right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
    };
  })()`);
  const { export: save, clear } = buttons;
  assert.match(save.text, /导出诊断包/);
  assert.match(clear.text, /清[空理]日志/);
  assert.equal(layout.count, 2);
  // Chromium can serialize flex-end as flow-end. Check the actual right edge too.
  assert.match(layout.justify, /^(flex|flow)-end$/);
  assert.ok(save.right < clear.left && Math.abs(save.centerY - clear.centerY) <= 1, 'Log actions overlap or wrap');
  assert.ok(Math.abs(layout.right - clear.right) <= 1, 'Log actions are not flush with the card content');
  ctx.record('logActions', { ...layout, buttons });
  await page.shot('settings-logs');
}

async function checkRelays(ctx, page) {
  await page.click('[data-system-tab="network"]');
  await page.until(`!!document.querySelector('${allRelays}')`);
  const [first, second] = ctx.brokers;
  const urls = ctx.brokers.map(b => b.url(page.name));
  assert.equal(urls.length, 2);
  for (const url of urls) assert.equal(new URL(url).hostname, '127.0.0.1');
  const panel = await page.eval(`(() => {
    const panel = document.querySelector('${network}').closest('[role=tabpanel]');
    return {
      engine: !!panel.querySelector('[data-engine-lan], [data-engine-address], [data-engine-pairing-code], input[type=password]'),
      text: panel.innerText,
      rows: [...panel.querySelectorAll('[data-relay-row]')].map(row => ({
        id: row.dataset.relayRow, url: row.querySelector('label [title]')?.innerText.trim(),
      })),
      urls: state().relays.map(r => r.url),
    };
  })()`);
  assert.equal(panel.engine, false);
  assert.doesNotMatch(panel.text, /局域网调试|局域网配对|引擎地址|配对口令/);
  assert.match(panel.text, /MQTT/);
  // Never run a batch probe against defaults or any user-configured external server.
  assert.deepEqual(panel.urls, urls);
  assert.deepEqual(panel.rows, urls.map((url, i) => ({ id: 'local' + i, url })));
  const buttons = await controls(page, { all: allRelays, first: testRelay(0), second: testRelay(1) });
  assert.equal(buttons.all.text, '测试全部');
  assert.equal(buttons.first.text, '测试');
  assert.equal(buttons.second.text, '测试');
  ctx.record('settingsNetwork', { engine: panel.engine, rows: panel.rows });

  async function probe(label, selector, expected) {
    const before = ctx.brokers.map(b => b.stats.connections);
    await page.click(selector);
    const results = await page.until(`(() => {
      const expected = ${JSON.stringify(expected)};
      const rows = [...document.querySelectorAll('${network} [data-relay-row]')];
      const results = rows.map(row => {
        const status = row.querySelector('[data-relay-test-status]');
        return status && {
          status: status.dataset.relayTestStatus, latency: status.dataset.relayLatencyMs,
          text: status.innerText.trim(),
          visible: status.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
        };
      });
      return results.length === expected.length && results.every((r,i) => r?.status === expected[i]) &&
        !document.querySelector('${allRelays}').disabled && results;
    })()`);
    const connections = ctx.brokers.map((b, i) => b.stats.connections - before[i]);
    ctx.record(label, { results, connections });
    for (const [i, result] of results.entries()) {
      assert.ok(result.visible);
      if (result.status === 'reachable') {
        assert.ok(connections[i] > 0, 'Missing a fresh MQTT connection to relay ' + i);
        assert.match(result.latency, /^\d+$/);
        assert.match(result.text, /^可达/);
        assert.equal(result.text.match(/(\d+)\s*ms/i)?.[1], result.latency);
      } else {
        assert.equal(result.latency, undefined);
        assert.doesNotMatch(result.text, /\d+\s*ms/i);
        assert.equal(result.text, result.status === 'idle' ? '未测试' : '不可达');
      }
    }
  }

  await probe('relaySingle', testRelay(1), ['idle', 'reachable']);
  await page.shot('settings-mqtt-single');
  try {
    // The loopback server accepts WebSocket and closes it before CONNACK.
    second.setOnline(false);
    await probe('relaySingleFailure', testRelay(1), ['idle', 'unreachable']);
    // Both rows must change in the first batch, even though only one was tested before.
    second.setOnline(true);
    first.setOnline(false);
    await probe('relayMixed', allRelays, ['unreachable', 'reachable']);
    await page.shot('settings-mqtt-mixed');
    second.setOnline(false);
    await probe('relayAllOffline', allRelays, ['unreachable', 'unreachable']);
    await page.shot('settings-mqtt-offline');
  } finally {
    first.setOnline(true);
    second.setOnline(true);
  }
  await probe('relayAllRecovered', allRelays, ['reachable', 'reachable']);
  await page.shot('settings-mqtt-recovered');
}

async function engineDialog(ctx, page) {
  const closed = `!document.querySelector('[data-desktop-handoff-overlay]') &&
    state().desktopHandoffState.status === 'idle' && !!document.querySelector('${openEngine}')`;
  const manual = action('manual');
  const address = dialog + ' [data-engine-lan] [data-engine-address]';
  const code = dialog + ' [data-engine-lan] [data-engine-pairing-code]';
  const collapsed = `document.querySelector('${manual}')?.getAttribute('aria-expanded') === 'false' &&
    !document.querySelector('${address}')?.getClientRects().length &&
    !document.querySelector('${code}')?.getClientRects().length`;
  await page.until(closed);
  assert.equal(await page.eval('state().capabilities.localEngineConnected'), false);
  await page.click(openEngine);
  await page.until(`!!document.querySelector('${dialog}')`);
  await page.click(manual, true);
  const buttons = await controls(page, {
    launch: action('launch-engine'),
    engine: action('download-engine'), desktop: action('download-desktop'),
    retry: action('retry-wakeup'), stay: action('continue-web'), manual,
  });
  assert.equal(buttons.engine.text, '下载引擎');
  assert.equal(buttons.launch.text, '启动并连接');
  assert.equal(buttons.desktop.text, '下载客户端');
  assert.equal(buttons.retry.text, '重新检测引擎');
  assert.equal(buttons.stay.text, '继续在网页版使用');
  assert.match(buttons.manual.text, /手动.*引擎/);
  assert.ok(await page.eval(collapsed));
  await page.shot('settings-engine-hover');
  // Hover only. Never trigger the OS protocol in a test profile.
  await page.click(action('launch-engine'), true);
  await page.shot('settings-launch-hover');
  await page.click(manual);
  await page.until(`document.querySelector('${manual}')?.getAttribute('aria-expanded') === 'true' &&
    !!document.querySelector('${code}')?.getClientRects().length`);
  const fields = await controls(page, { address, code });
  assert.equal(await page.eval(`document.querySelector('${action('launch-engine')}').disabled`), true);
  assert.equal(fields.address.type, 'text');
  assert.equal(fields.code.type, 'password');
  assert.equal(await page.eval(`document.querySelector('${action('connect')}')?.disabled`), true);
  await page.shot('settings-engine-manual');
  await page.click(manual);
  await page.until(collapsed);
  // The profile blocks engine discovery. A retry must run again and return to the same dialog.
  const initialStart = await page.eval('state().desktopHandoffState.startedAtMs');
  assert.ok(Number.isFinite(initialStart));
  await page.click(action('retry-wakeup'));
  const retryStart = await page.until(`state().desktopHandoffState.startedAtMs > ${initialStart} &&
    state().desktopHandoffState.status === 'not-installed-fallback' &&
    document.querySelector('${dialog}') && state().desktopHandoffState.startedAtMs`);
  await page.click(action('continue-web'));
  await page.until(closed);
  await page.click(openEngine);
  await page.until(`!!document.querySelector('${dialog}')`);
  // Even with keyboard focus in a text field Escape must dismiss the overlay.
  await page.click(manual);
  await page.click(address);
  assert.ok(await page.eval(`document.activeElement === document.querySelector('${address}')`));
  await page.key('Escape');
  await page.until(closed);
  assert.equal(await page.eval('state().screen'), 'menu');
  ctx.record('engineDisconnected', { buttons, fields, initialStart, retryStart, continueWeb: true, escape: true });
  await page.shot('settings-engine-dismissed');
}

export async function settings(ctx) {
  const [page] = ctx.players;
  await runtimeLogs(ctx, page);
  await checkRelays(ctx, page);
  await page.key('Escape');
  await page.until(`!document.querySelector('[data-system-preferences-page]')`);
  await engineDialog(ctx, page);
}
