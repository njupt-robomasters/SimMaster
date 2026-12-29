import { describe, expect, it } from 'vitest';
import { MinimapVisibilityMode } from '@/contracts';
import { decodeEnvelope, encodeEnvelope } from '../ProtoCodec';
import { extractLobbyRulesFromMeta, sanitizeLobbyRules } from '../multiplayer/multiplayerStateSync';

describe('LobbyRulesState minimap_visibility, shared with MinimapRulesTests.cs', () => {
  it.each([
    ['5A023A00', 'BA02021200', MinimapVisibilityMode.Off],
    ['5A043A023001', 'BA020412023001', MinimapVisibilityMode.TeamOnly],
    ['5A043A023002', 'BA020412023002', MinimapVisibilityMode.Both],
  ] as const)('reads room metadata %s and rule update %s', (meta, patch, mode) => {
    const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16));
    const rules = decodeEnvelope(bytes(meta)).roomMeta!.rules!;
    expect(extractLobbyRulesFromMeta(rules).minimapVisibility).toBe(mode);
    expect(sanitizeLobbyRules(decodeEnvelope(bytes(patch)).updateConfig!.rules!).minimapVisibility).toBe(mode);
    const encoded = encodeEnvelope({ roomMeta: { rules: { minimapVisibility: mode } } });
    expect(decodeEnvelope(encoded).roomMeta?.rules?.minimapVisibility).toBe(mode);
  });

  it('never elevates an invalid room snapshot to full visibility', () => {
    expect(extractLobbyRulesFromMeta({ minimapVisibility: 3 }).minimapVisibility).toBe(MinimapVisibilityMode.Off);
  });
});
