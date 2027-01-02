'use strict';

const fs = require('node:fs');

const WSL_GPU_ENV_KEYS = Object.freeze([
  'MESA_D3D12_DEFAULT_ADAPTER_NAME',
  'GALLIUM_THREAD',
]);

const DXCORE_LIBS = ['/usr/lib/wsl/lib/libdxcore.so', 'libdxcore.so'];
const DXCORE_PROP_DRIVER_DESCRIPTION = 2;
const DXCORE_PROP_HARDWARE_ID = 3;
const DXCORE_PROP_DEDICATED_MEMORY = 7;
const DXCORE_PROP_IS_HARDWARE = 11;
const DXCORE_PROP_IS_INTEGRATED = 12;

let cachedDxCore = undefined;

function guidToBytesLE(guid) {
  const b = Buffer.from(guid.replace(/-/g, ''), 'hex');
  b.subarray(0, 4).reverse();
  b.subarray(4, 6).reverse();
  b.subarray(6, 8).reverse();
  return b;
}

function loadWslDxCore() {
  if (cachedDxCore !== undefined) return cachedDxCore;
  cachedDxCore = null;
  let koffi;
  try {
    koffi = require('koffi');
  } catch {
    return null;
  }
  let lib = null;
  for (const candidate of DXCORE_LIBS) {
    try {
      lib = koffi.load(candidate);
      break;
    } catch {
      // Try next library path
    }
  }
  if (!lib) return null;
  try {
    cachedDxCore = {
      koffi,
      ptrSize: koffi.sizeof('void *'),
      createFactory: lib.func('int32_t DXCoreCreateAdapterFactory(const uint8_t *riid, _Out_ void **ppv)'),
      iidFactory: guidToBytesLE('78ee5945-c36e-4b13-a669-005dd11c0f06'),
      attrD3d12Graphics: guidToBytesLE('0c9ece4d-2f6e-4f01-8c96-e89e331b47b1'),
      iidList: guidToBytesLE('526c7776-40e9-459b-b711-f32ad76dfc28'),
      iidAdapter: guidToBytesLE('f0db4c7f-fe5a-42a2-bd62-f2a6cf6fc83e'),
      pRelease: koffi.proto('uint32_t SimMasterDxCoreRelease(void *self)'),
      pCreateList: koffi.proto(
        'int32_t SimMasterDxCoreCreateAdapterList(void *self, uint32_t n, const uint8_t *attrs, const uint8_t *riid, _Out_ void **ppv)',
      ),
      pGetAdapter: koffi.proto(
        'int32_t SimMasterDxCoreGetAdapter(void *self, uint32_t idx, const uint8_t *riid, _Out_ void **ppv)',
      ),
      pGetCount: koffi.proto('uint32_t SimMasterDxCoreGetAdapterCount(void *self)'),
      pGetProp: koffi.proto(
        'int32_t SimMasterDxCoreGetProperty(void *self, uint32_t prop, size_t size, void *data)',
      ),
      pGetPropSize: koffi.proto(
        'int32_t SimMasterDxCoreGetPropertySize(void *self, uint32_t prop, _Out_ size_t *outSize)',
      ),
    };
  } catch {
    cachedDxCore = null;
  }
  return cachedDxCore;
}

function dxCoreVcall(dx, obj, slot, ptrProto) {
  const vtbl = dx.koffi.decode(obj, 'void *');
  const fnPtr = dx.koffi.decode(vtbl, slot * dx.ptrSize, 'void *');
  return dx.koffi.decode(fnPtr, ptrProto);
}

/**
 * Enumerate D3D12 graphics adapters exposed via WSL2's /dev/dxg + libdxcore.so.
 * Returns [] cleanly outside WSL2 or if DXCore fails.
 */
function readWslDxCoreAdapters() {
  const dx = loadWslDxCore();
  if (!dx) return [];
  const release = (obj) => {
    if (!obj) return;
    try {
      dxCoreVcall(dx, obj, 2, dx.pRelease)(obj);
    } catch {
      // Ignore cleanup errors
    }
  };
  let factory = null;
  let list = null;
  try {
    const outFactory = [null];
    if (dx.createFactory(dx.iidFactory, outFactory) < 0 || !outFactory[0]) return [];
    factory = outFactory[0];
    const outList = [null];
    if (dxCoreVcall(dx, factory, 3, dx.pCreateList)(
      factory, 1, dx.attrD3d12Graphics, dx.iidList, outList,
    ) < 0 || !outList[0]) {
      return [];
    }
    list = outList[0];
    const count = dxCoreVcall(dx, list, 4, dx.pGetCount)(list);
    const adapters = [];
    for (let i = 0; i < count; i++) {
      let adapter = null;
      try {
        const outAdapter = [null];
        if (dxCoreVcall(dx, list, 3, dx.pGetAdapter)(list, i, dx.iidAdapter, outAdapter) < 0 || !outAdapter[0]) {
          continue;
        }
        adapter = outAdapter[0];
        const getProp = dxCoreVcall(dx, adapter, 6, dx.pGetProp);
        const getPropSize = dxCoreVcall(dx, adapter, 7, dx.pGetPropSize);
        const sz = [0];
        if (getPropSize(adapter, DXCORE_PROP_DRIVER_DESCRIPTION, sz) < 0 || sz[0] <= 0 || sz[0] > 4096) {
          continue;
        }
        const descBuf = Buffer.alloc(sz[0]);
        if (getProp(adapter, DXCORE_PROP_DRIVER_DESCRIPTION, descBuf.length, descBuf) < 0) continue;
        const hwBuf = Buffer.alloc(1);
        const intBuf = Buffer.alloc(1);
        const memBuf = Buffer.alloc(8);
        const hwidBuf = Buffer.alloc(16);
        if (getProp(adapter, DXCORE_PROP_IS_HARDWARE, 1, hwBuf) < 0) continue;
        if (getProp(adapter, DXCORE_PROP_IS_INTEGRATED, 1, intBuf) < 0) continue;
        const hasMem = getProp(adapter, DXCORE_PROP_DEDICATED_MEMORY, 8, memBuf) >= 0;
        const hasHwid = getProp(adapter, DXCORE_PROP_HARDWARE_ID, 16, hwidBuf) >= 0;
        const description = descBuf.toString('utf8').replace(/\0.*$/, '').trim();
        if (!description) continue;
        adapters.push({
          description,
          hardware: hwBuf[0] !== 0,
          integrated: intBuf[0] !== 0,
          dedicatedMemoryBytes: hasMem ? Number(memBuf.readBigUInt64LE(0)) : 0,
          vendorId: hasHwid ? hwidBuf.readUInt32LE(0).toString(16).padStart(4, '0') : undefined,
          deviceId: hasHwid ? hwidBuf.readUInt32LE(4).toString(16).padStart(4, '0') : undefined,
        });
      } finally {
        release(adapter);
      }
    }
    return adapters;
  } catch {
    return [];
  } finally {
    release(list);
    release(factory);
  }
}

function detectWslGpu({
  dxgPath = '/dev/dxg',
  env = process.env,
  session,
  ozoneBackend,
  useGlx,
  gl = '',
  angle = '',
  readAdapters = readWslDxCoreAdapters,
} = {}) {
  const hasWayland = Boolean(env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland');
  const hasX11 = Boolean(env.DISPLAY);
  const resolvedSession = session ?? (hasWayland ? 'wayland' : hasX11 ? 'x11' : 'unknown');
  const resolvedOzoneBackend = ozoneBackend ?? (session ?? (hasX11 ? 'x11' : hasWayland ? 'wayland' : 'unknown'));
  const resolvedUseGlx = useGlx ?? (
    resolvedOzoneBackend === 'x11' &&
    (!gl || gl === 'desktop' || gl === 'angle') &&
    (!angle || angle === 'gl')
  );

  if (
    resolvedSession === 'unknown' ||
    (resolvedOzoneBackend && !['auto', 'x11', 'wayland'].includes(resolvedOzoneBackend)) ||
    /swiftshader|disabled|mock/.test(gl + ' ' + angle)
  ) {
    return null;
  }

  try {
    fs.accessSync(dxgPath, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    return null;
  }

  let rawAdapters;
  try {
    rawAdapters = readAdapters();
  } catch (err) {
    return {
      platform: 'wsl',
      env: {},
      switches: [],
      warnings: [],
      probe: {
        session: resolvedSession,
        ozoneBackend: resolvedOzoneBackend,
        useGlx: resolvedUseGlx,
        wslD3d12: true,
        wslAdapters: [],
        error: err.message,
      },
    };
  }

  const adapters = (Array.isArray(rawAdapters) ? rawAdapters : []).filter(
    a => a && a.hardware === true && typeof a.description === 'string' && a.description.trim(),
  );
  const userGalliumThread = String(env.GALLIUM_THREAD || '').trim();
  // Mesa Gallium D3D12's threaded driver context (`gdrv0`) deadlocks in futex_do_wait under
  // Chromium's GPU watchdog during WebGL2 resource eviction/shader linking on WSLg.
  const wslGalliumThread = adapters.length > 0 ? (userGalliumThread || '0') : undefined;

  const userChoice = String(env.MESA_D3D12_DEFAULT_ADAPTER_NAME || '').trim();
  let wslAdapter;
  let wslIgnoredAdapter;
  if (userChoice) {
    const matches = adapters.filter(a =>
      a.description.toLowerCase().includes(userChoice.toLowerCase()),
    );
    if (matches.length > 0) {
      // Normalize substring overrides to the matched adapter's canonical description.
      const bestMatch = matches.reduce((prev, curr) =>
        ((Number(curr.dedicatedMemoryBytes) || 0) > (Number(prev.dedicatedMemoryBytes) || 0) ? curr : prev),
      );
      wslAdapter = bestMatch.description.trim();
    } else {
      wslIgnoredAdapter = userChoice;
    }
  }
  if (!wslAdapter) {
    const discrete = adapters.filter(a => a.integrated === false);
    const integrated = adapters.filter(a => a.integrated === true);
    if (discrete.length > 0 && (integrated.length > 0 || discrete.length > 1)) {
      const best = discrete.reduce((prev, curr) =>
        ((Number(curr.dedicatedMemoryBytes) || 0) > (Number(prev.dedicatedMemoryBytes) || 0) ? curr : prev),
      );
      wslAdapter = best.description.trim();
    }
  }

  const warnings = [];
  if (wslIgnoredAdapter) {
    const available = adapters.map(a => a.description);
    const fallback = wslAdapter
      ? `falling back to ${JSON.stringify(wslAdapter)}`
      : 'falling back to system default adapter';
    warnings.push(
      `Ignoring MESA_D3D12_DEFAULT_ADAPTER_NAME=${JSON.stringify(wslIgnoredAdapter)} ` +
      `(no matching DXCore adapter; available: ${JSON.stringify(available)}); ${fallback}.`,
    );
  }

  const gpuEnv = {};
  if (wslAdapter) gpuEnv.MESA_D3D12_DEFAULT_ADAPTER_NAME = wslAdapter;
  if (wslGalliumThread) gpuEnv.GALLIUM_THREAD = wslGalliumThread;

  // On WSLg X11 (XWayland without DRI3), ANGLE gl-egl has no hardware EGL window config and
  // Chromium unconditionally falls back to software compositing (`gl_surface_egl.cc(391)`) ~25 ms
  // into startup, tearing down any WebGL2 context created during that window (`WebGL2 context lost`).
  // Pass `--disable-gpu-compositing` upfront so hardware WebGL2 (`enabled_readback`) starts cleanly.
  const glFlag = String(gl || '').trim();
  const angleFlag = String(angle || '').trim();
  const switches =
    resolvedOzoneBackend === 'x11' && adapters.length > 0 && (!glFlag || glFlag === 'angle') && !angleFlag
      ? (glFlag === 'angle'
        ? [['use-angle', 'gl-egl'], ['disable-gpu-compositing']]
        : [['use-gl', 'angle'], ['use-angle', 'gl-egl'], ['disable-gpu-compositing']])
      : [];

  const probe = {
    session: resolvedSession,
    ozoneBackend: resolvedOzoneBackend,
    useGlx: resolvedUseGlx,
    wslD3d12: true,
    wslAdapters: adapters,
    ...(wslAdapter ? { wslAdapter } : {}),
    ...(wslGalliumThread ? { wslGalliumThread } : {}),
    ...(wslIgnoredAdapter ? { wslIgnoredAdapter } : {}),
  };

  return {
    platform: 'wsl',
    env: gpuEnv,
    switches,
    warnings,
    probe,
  };
}

module.exports = {
  WSL_GPU_ENV_KEYS,
  readWslDxCoreAdapters,
  detectWslGpu,
};
