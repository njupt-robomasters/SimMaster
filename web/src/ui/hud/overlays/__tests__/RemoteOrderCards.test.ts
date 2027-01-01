import { expect, it } from 'vitest';
import { remoteShortcut } from '../RemoteOrderCards';

it.each(['Digit', 'Numpad'])('matches %s keys to the same order as the remote supply cards', prefix => {
  expect([1, 2, 3].map(key => remoteShortcut(prefix + key))).toEqual(['hp', 'ammo17', 'ammo42']);
  for (const other of [prefix + 0, prefix + 4, prefix + 12, 'KeyH', 'Enter']) {
    expect(remoteShortcut(other)).toBeUndefined();
  }
});
