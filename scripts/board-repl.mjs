// Translate the shared board manifests into Renode's platform description language.
// Only wiring syntax and peripheral model names belong here. Addresses, IRQs,
// clock rates, bus membership and chip selects come from the same files as QEMU.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const boardRoot = fileURLToPath(new URL('../backend/SimMaster.Core/Boards/', import.meta.url));
const hex = n => '0x' + n.toString(16).toUpperCase();
const list = values => '[' + values.join(', ') + ']';

export function boardDescriptionNames() {
  const files = fs.readdirSync(boardRoot).filter(name => name.endsWith('.board.json')).sort();
  if (!files.length) throw new Error('No MCU board manifests found');
  return files.map(name => name.replace(/\.board\.json$/, '.repl'));
}

export function stageBoardDescriptions(destination) {
  const names = boardDescriptionNames();
  fs.mkdirSync(destination, { recursive: true });
  for (const name of names) {
    const source = path.join(boardRoot, name.replace(/\.repl$/, '.board.json'));
    const board = JSON.parse(fs.readFileSync(source, 'utf8'));
    if (name !== board.platform + '.repl') throw new Error('Board platform mismatch in ' + source);
    fs.writeFileSync(path.join(destination, name), renderBoardDescription(board));
  }
  return names;
}

export function renderBoardDescription(board) {
  const blocks = ['// Generated from ' + board.platform + '.board.json'];
  const add = (head, ...props) => blocks.push([head, ...props.filter(Boolean).map(s => '    ' + s)].join('\n'));
  const sensor = board.peripherals.find(p => p.sensor)?.sensor;
  const useSyscfg = board.peripherals.some(p => p.kind === 'syscfg' && p.revision === 2);
  for (const m of board.memory) {
    if (m.qemuOnly) continue;
    const span = m.base % 4096 ? `<${hex(m.base)}, +${hex(m.size)}>` : hex(m.base);
    add(`${m.name}: Memory.MappedMemory @ sysbus ${span}`, `size: ${hex(m.size)}`);
  }
  for (const device of board.peripherals) {
    if (device.qemuOnly) continue;
    // Renode exposes only the timers fitted with its existing PWM models.
    const p = { ...device, ...device.renode };
    const { name, base, irq, revision } = p;
    const address = hex(base);
    const range = `<${address}, +${hex(p.size)}>`;
    const emit = (model, ...props) => add(`${name}: ${model} @ sysbus ${address}`, ...props);
    const mapped = (model, ...props) => add(`${name}: ${model} @ sysbus ${range}`, ...props);
    const interrupt = irq.length ? '-> nvic@' + irq[0] : '';
    const frequency = p.frequency && 'frequency: ' + p.frequency;
    switch (p.kind) {
      case 'flash':
        if (p.optionBase !== undefined) {
          add(`${name}: MTD.PersistentF407Flash @ {
        sysbus ${address};
        sysbus new Bus.BusMultiRegistration { address: ${hex(p.optionBase)}; size: ${hex(p.optionSize)}; region: "optionBytes" }
    }`, 'flash: flash');
        } else emit('MTD.PersistentH723Flash', 'flash: flash', interrupt);
        break;
      case 'nvic':
        emit('IRQControllers.FastCortexMNvic', 'priorityMask: ' + hex(p.priorityMask),
          'systickFrequency: ' + board.frequency, 'IRQ -> cpu@0');
        add('cpu: CPU.CortexM @ sysbus', 'cpuType: ' + JSON.stringify(board.renodeCpuType ?? board.cpuType),
          board.mpuRegions && 'numberOfMPURegions: ' + board.mpuRegions, 'nvic: ' + name);
        break;
      case 'dwt':
        emit('Timers.Stm32DwtCounter', 'frequency: ' + board.frequency, revision === 2 && 'cpu: cpu');
        break;
      case 'pwr':
        emit(revision === 1 ? 'Miscellaneous.STM32_PWR' : 'Miscellaneous.Stm32H7PwrStub');
        break;
      case 'rtc':
        emit('Timers.STM32F4_RTC', p.exti ? 'AlarmIRQ -> exti@' + p.exti[0] : 'AlarmIRQ ' + interrupt,
          p.exti && 'WakeupIRQ -> exti@' + p.exti[1]);
        break;
      case 'rcc':
        if (revision === 1) emit('Miscellaneous.STM32F4_RCC', 'rtcPeripheral: rtc');
        else {
          // RCC updates the NVIC clock when firmware switches to the PLL.
          if (!Number.isSafeInteger(p.hseFrequency) || p.hseFrequency <= 0)
            throw new Error(`Missing or invalid hseFrequency for ${name}`);
          emit('Miscellaneous.STM32H7_RCC', 'nvic: nvic', 'hseFrequency: ' + p.hseFrequency);
        }
        break;
      case 'crc':
        // Renode 1.17.1 rejects H7 CRC at construction. Its platform leaves that block unmapped.
        if (revision === 1) emit('CRC.STM32_CRC', 'series: STM32Series.F4');
        break;
      case 'exti':
        emit('IRQControllers.STM32' + (revision === 1 ? 'F4' : 'H7') + '_EXTI',
          revision === 1 && 'numberOfOutputLines: 24',
          '[0-4] -> nvic@' + list(irq.slice(0, 5)), '[5-9] -> nvicInput' + irq[5] + '@[0-4]',
          '[10-15] -> nvicInput' + irq[6] + '@[0-5]',
          list(p.extraLines) + ' -> nvic@' + list(irq.slice(7)));
        for (const [n, count] of [[irq[5], 5], [irq[6], 6]]) {
          add('nvicInput' + n + ': Miscellaneous.CombinedInput @ none', 'numberOfInputs: ' + count, '-> nvic@' + n);
        }
        break;
      case 'syscfg':
        // Directly wired GPIOs already drive EXTI in Renode's first-generation model.
        if (revision === 2) emit('Miscellaneous.STM32_SYSCFG', '[0-15] -> exti@[0-15]');
        break;
      case 'gpio': {
        const target = useSyscfg ? 'syscfg#' + p.syscfg : 'exti';
        const selects = [p.accelCs, p.gyroCs];
        const pins = Array.from({ length: 16 }, (_, i) => i).filter(i => !selects.includes(i));
        const reset = ['modeResetValue', 'outputSpeedResetValue', 'pullUpPullDownResetValue']
          .filter(k => k in p).map(k => k + ': ' + hex(p[k]));
        mapped('GPIOPort.STM32_GPIOPort', ...reset, 'numberOfAFs: 16',
          list(pins) + ' -> ' + target + '@' + list(pins),
          ...selects.map((pin, i) => pin !== undefined && `${pin} -> ${target}@${pin} | ${sensor}@${i}`));
        break;
      }
      case 'dma':
        emit('DMA.Stm32F4Dma', '[0-' + (irq.length - 1) + '] -> nvic@' + list(irq));
        break;
      case 'dmamux':
        emit('Miscellaneous.STM32_DMAMUX', 'numberOfInputRequestChannels: ' + p.inputs,
          'numberOfOutputRequestChannels: ' + p.outputs, 'numberOfRequestGeneratorChannels: ' + p.generators,
          ...board.peripherals.filter(d => d.kind === 'dma').map((d, i) => {
            const span = d.irq.length;
            return `[${i * span}-${(i + 1) * span - 1}] -> ${d.name}@[0-${span - 1}]`;
          }));
        break;
      case 'uart':
        if (p.dma) mapped('UART.STM32_UART', frequency, interrupt, 'DMARequest -> dma' + p.dma + '@' + p.rx);
        else emit('UART.Stm32H7Usart', frequency, 'IRQ ' + interrupt, 'ReceiveDmaRequest -> dmamux1@' + p.rx,
          p.tx != null && 'TransmitDmaRequest -> dmamux1@' + p.tx);
        break;
      case 'spi':
        emit(revision === 1 ? 'SPI.F407Spi' : 'SPI.STM32H7_SPI', 'IRQ ' + interrupt);
        if (p.sensor) add(`${p.sensor}: Sensors.Bmi088SpiSensor @ ${name}`);
        break;
      case 'can':
        mapped('CAN.F407BxCan', p.master && 'master: ' + p.master, '[0-3] -> nvic@' + list(irq));
        break;
      case 'fdcan':
        emit('CAN.H723Mcan', ...irq.map((n, i) => 'Line' + i + ' -> nvic@' + n), 'messageRAM: canMessageRAM');
        break;
      case 'timer':
        emit(p.channel ? 'Timers.H723PwmTimer' : 'Timers.PwmRegisters', interrupt,
          p.channel && 'channel: ' + p.channel, frequency, 'initialLimit: ' + hex(p.initialLimit));
        break;
      case 'otg':
        emit('USB.Stm32OtgDwc2', 'numDevEp: ' + p.numDevEp, 'totalFifoWords: ' + p.totalFifoWords, 'IRQ ' + interrupt);
        break;
      case 'octospi':
        emit('Miscellaneous.W25Q64Controller');
        break;
      default:
        throw new Error('Unknown MCU device: ' + p.kind);
    }
  }
  // Standard ARMv7-M bit-band alias windows.
  if (board.bitband) {
    add('bitbandPeripherals: Miscellaneous.BitBanding @ sysbus <0x42000000, +0x2000000>', 'peripheralBase: 0x40000000');
    add('bitbandSram: Miscellaneous.BitBanding @ sysbus <0x22000000, +0x200000>', 'peripheralBase: 0x20000000');
  }
  if (board.tags?.length) add('sysbus:', 'init:', ...board.tags.map(
    t => `    Tag <${hex(t.base)}, ${hex(t.base + t.size - 1)}> "${t.name}"`));
  return blocks.join('\n\n') + '\n';
}
