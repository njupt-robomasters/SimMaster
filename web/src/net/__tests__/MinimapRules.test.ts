import { describe, expect, it } from 'vitest';
import { decodeEnvelope, encodeEnvelope } from '../ProtoCodec';
import { extractLobbyRulesFromMeta, sanitizeLobbyRules } from '../multiplayer/RoomMembership';

describe('LobbyRulesState assist_info_enhanced wire contract (field 22)', () => {
  it.each([false, true])('round-trips room metadata and config update with assistInfoEnhanced=%s', (enabled) => {
    const metaBytes = encodeEnvelope({ roomMeta: { rules: { assistInfoEnhanced: enabled } } });
    const patchBytes = encodeEnvelope({ updateConfig: { rules: { assistInfoEnhanced: enabled } } });

    const decodedMetaRules = decodeEnvelope(metaBytes).roomMeta!.rules!;
    const decodedPatchRules = decodeEnvelope(patchBytes).updateConfig!.rules!;

    expect(decodedMetaRules.assistInfoEnhanced).toBe(enabled);
    expect(decodedPatchRules.assistInfoEnhanced).toBe(enabled);
    expect(extractLobbyRulesFromMeta(decodedMetaRules).assistInfoEnhanced).toBe(enabled);
    expect(sanitizeLobbyRules(decodedPatchRules).assistInfoEnhanced).toBe(enabled);
  });

  it('treats omitted proto3 wire bool as false in RoomMeta and defaults new rooms to true', () => {
    expect(extractLobbyRulesFromMeta({}).assistInfoEnhanced).toBe(false);
    expect(sanitizeLobbyRules({}).assistInfoEnhanced).toBe(true);
  });
});
