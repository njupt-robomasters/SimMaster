#!/usr/bin/env node
// node scripts/verify-mcu-usb.mjs [--source ../rmpp] [--package latest|path] [--backend qemu]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { lab, readJson, root, run, stringOption, writeJson } from './mcu-lab.mjs';
import { digest, fetchFixture, mcuSources, targets } from './mcu-fixture.mjs';

const settings = lab('mcu-usb', { source: stringOption });
const { backends, dotnet, env, out, runtimes, spec, values } = settings;
const join = path.join;
const rmpp = values.source ? path.resolve(values.source) : path.resolve(root, '../rmpp');
const fixture = join(mcuSources, 'usb');
const upstream = {
  repository: 'STMicroelectronics/stm32-mw-usb-device', tag: 'v2.11.7',
  sha256: 'eacfb4433c79f403b2b01aec19033a3956a009fbdfd51caaa177862ae8243515',
  files: ['Core', 'Class/CDC', 'Class/CompositeBuilder', 'LICENSE.md'],
};
const vendor = await fetchFixture(join(root, 'tools', 'cache', 'usb-cdc'), env, upstream);
const binary = 'arm-none-eabi-gcc' + (spec.isPosix ? '' : '.exe');
const localGcc = join(root, 'tools', spec.platformDir, 'arm-none-eabi', 'bin', binary);
const gcc = process.env.ARM_GCC || (fs.existsSync(localGcc) ? localGcc : binary);

function only(directory, pattern) {
  const names = fs.readdirSync(directory).filter(f => pattern.test(f));
  assert.equal(names.length, 1, 'Expected one ' + pattern + ' in ' + directory);
  return names[0];
}

async function compile({ chip, scenario, board }) {
  // Use the same CubeMX startup, pin configuration and USB driver as the selected app.
  const app = scenario.rmppApps[board.boardId];
  const cmake = fs.readFileSync(join(rmpp, 'app', app, 'board.cmake'), 'utf8');
  const boardName = cmake.match(/set\(RMPP_BOARD\s+([\w-]+)\)/)?.[1];
  assert.ok(boardName, 'Missing RMPP_BOARD for ' + app);
  const dir = join(rmpp, 'boards', boardName);
  const device = fs.readFileSync(join(dir, 'cmake', 'stm32cubemx', 'CMakeLists.txt'), 'utf8')
    .match(/\bSTM32[A-Z]\d+xx\b/)?.[0];
  assert.ok(device, 'Missing STM32 device in CubeMX configuration');
  const drivers = join(dir, 'Drivers');
  const family = only(drivers, /^STM32\w+xx_HAL_Driver$/).replace('_HAL_Driver', '');
  const hal = join(drivers, family + '_HAL_Driver');
  const cmsis = join(drivers, 'CMSIS');
  const prefix = family.toLowerCase();
  const core = join(dir, 'Core');
  const controller = chip.peripherals.find(p => p.kind === 'otg' && p.enabled);
  assert.ok(controller && chip.cdcCount > 0 && 2 * chip.cdcCount <= controller.numDevEp);
  const usb = controller.name.toUpperCase();
  const includes = [fixture, join(core, 'Inc'), join(hal, 'Inc'), join(hal, 'Inc', 'Legacy'),
    join(cmsis, 'Device', 'ST', family, 'Include'), join(cmsis, 'Include'),
    ...['Core', 'Class/CDC', 'Class/CompositeBuilder'].map(part => join(vendor, part, 'Inc'))];
  const sources = [
    join(fixture, 'echo.c'), join(dir, only(dir, /^startup_\w+\.s$/i)),
    join(core, 'Src', 'system_' + prefix + '.c'), join(core, 'Src', 'usb_otg.c'),
    ...['hal', 'hal_cortex', 'hal_pcd', 'hal_pcd_ex', 'hal_rcc', 'hal_gpio', 'hal_pwr', 'hal_pwr_ex', 'll_usb']
      .map(name => join(hal, 'Src', prefix + '_' + name + '.c')),
    ...['usbd_core', 'usbd_ioreq', 'usbd_ctlreq'].map(name => join(vendor, 'Core', 'Src', name + '.c')),
    join(vendor, 'Class/CDC/Src/usbd_cdc.c'), join(vendor, 'Class/CompositeBuilder/Src/usbd_composite_builder.c'),
  ];
  const elf = join(out, chip.platform + '.elf');
  await run(gcc, ['-mcpu=' + chip.cpuType, '-mthumb', '-mfpu=fpv4-sp-d16', '-mfloat-abi=hard',
    '-std=gnu11', '-O2', '-g', '-ffunction-sections', '-fdata-sections', '-Wl,--gc-sections',
    '--specs=nano.specs', '--specs=nosys.specs', '-DUSE_HAL_DRIVER', '-D' + device, '-DCDC_PORTS=' + chip.cdcCount,
    '-DUSB_HANDLE=hpcd_USB_' + usb, '-DUSB_INIT=MX_USB_' + usb + '_PCD_Init',
    '-DUSB_IRQ=' + usb + '_IRQHandler', '-DUSB_IRQN=' + usb + '_IRQn',
    ...includes.map(d => '-I' + d), ...sources, '-T', join(dir, only(dir, /\.ld$/)), '-o', elf],
    { env, log: join(out, chip.platform + '-build.log'), timeout: 120000 });
  return elf;
}

const host = join(out, 'host');
await run(dotnet, ['build', 'backend/SimMaster.Mcu.Bench', '-c', 'Release', '--nologo',
  '--disable-build-servers', '-p:ArtifactsPath=' + host], { env, log: join(out, 'build.log'), timeout: 180000 });
const bench = join(host, 'bin', 'SimMaster.Mcu.Bench', 'release', 'SimMaster.Mcu.Bench.dll');
const results = [];
for (const target of targets(settings)) {
  const elf = await compile(target);
  const sha256 = await digest(elf);
  for (const backend of backends) {
    const { platform } = target.chip;
    const dir = join(out, platform, backend);
    await run(dotnet, [bench, 'usb', backend, runtimes[backend], platform, elf, dir], { env });
    const result = readJson(join(dir, 'result.json'));
    console.log(platform, backend, result.enumerationMs + ' ms', result.echoed);
    results.push({ ...result, sha256 });
  }
}
writeJson(join(out, 'summary.json'), { upstream, results });
console.log(out);
