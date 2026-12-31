import { describe, expect, it } from 'vitest';
import { IdentityService } from '@/identity/IdentityService';
import { AuthorityLease, LEASE_MS, VOTE_HOLD_MS } from '../migration/AuthorityLease';
import { createInitialMigrationState } from '../migration/migrationFrames';
import { MemoryStorage } from './roomBus';
import { electionMember } from './roomRecoveryFixture';

async function electorate() {
  let steady = 0, wall = Date.now();
  const nodes = await Promise.all(['host', 'b', 'c', 'd', 'e'].map(async peer => {
    const service = new IdentityService({ storage: new MemoryStorage() });
    const id = (await service.createIdentity(peer)).publicPlayerId;
    const state = {
      ...createInitialMigrationState(), roomId: 'test-room', roomCode: '123456', active: true, authorityEpoch: 1,
      actingHostPeerId: 'host', selfPeerId: peer, selfPublicId: id,
    };
    return { state, id, peer, service, lease: new AuthorityLease(service, () => steady, () => wall) };
  }));
  const members = nodes.map(n => electionMember(n.peer, n.id));
  for (const node of nodes) node.lease.seed(node.state, members);
  return {
    nodes, advance: (delta: number) => { steady += delta; wall += delta; },
    adjustWall: (delta: number) => { wall += delta; },
  };
}

describe('Signed majority leases', () => {
  it('requires distinct registered voters, a matching room and the exact pending ballot', async () => {
    const { nodes: [host, b, c, d] } = await electorate();
    const request = host.lease.request(host.state, false)!;
    const bVote = (await b.lease.vote(b.state, host.peer, request))!;
    const cVote = (await c.lease.vote(c.state, host.peer, request))!;
    expect(await d.lease.vote(d.state, host.peer, { ...request, roomId: 'different' })).toBeUndefined();
    expect(await host.lease.collect(host.state, b.peer, bVote)).toBeUndefined();
    expect(await host.lease.collect(host.state, b.peer, bVote)).toBeUndefined();
    expect(await host.lease.collect(host.state, c.peer, bVote)).toBeUndefined();
    expect(await host.lease.collect(host.state, c.peer, { ...cVote, requestId: 'earlier' })).toBeUndefined();
    expect(await host.lease.collect(host.state, c.peer, cVote)).toEqual(request);
    const cert = host.lease.currentCertificate()!;
    expect(await d.lease.verifyClaim(d.state, host.peer, request.epoch, cert)).toBe(true);
    expect(await d.lease.verifyClaim(d.state, host.peer, request.epoch, {
      ...cert, votes: [cert.votes[0], cert.votes[0]],
    })).toBe(false);
  });

  it('expires a sleeping writer and in-flight votes even if its monotonic clock stopped', async () => {
    const { nodes: [host, b, c], adjustWall, advance } = await electorate();
    const request = host.lease.request(host.state, false)!;
    const bVote = (await b.lease.vote(b.state, host.peer, request))!;
    const cVote = (await c.lease.vote(c.state, host.peer, request))!;
    adjustWall(LEASE_MS + 1);
    expect(host.lease.isHeld(host.state)).toBe(false);
    expect(await host.lease.collect(host.state, b.peer, bVote)).toBeUndefined();
    expect(await host.lease.collect(host.state, c.peer, cVote)).toBeUndefined();
    expect(host.lease.isHeld(host.state)).toBe(false);
    expect(b.lease.request(b.state, true)).toBeUndefined();
    advance(VOTE_HOLD_MS);
    const election = b.lease.request(b.state, true)!;
    expect(election.epoch).toBe(2);
    expect(await c.lease.vote(c.state, b.peer, election)).toBeDefined();
    expect(await c.lease.vote(c.state, host.peer, request)).toBeUndefined();
  });

  it('rechecks a promise when asynchronous signing overlaps a handover or resignation', async () => {
    const { nodes: [host, b, c, d], advance } = await electorate();
    const renewal = host.lease.request(host.state, false)!;
    const vote = c.lease.vote(c.state, host.peer, renewal);
    c.state.actingHostPeerId = b.peer;
    c.state.authorityEpoch++;
    c.lease.transfer(c.state);
    expect(await vote).toBeUndefined();
    advance(VOTE_HOLD_MS);
    const election = b.lease.request(b.state, true)!;
    expect(await d.lease.vote(d.state, b.peer, election)).toBeDefined();
    expect(d.lease.mayTransfer(host.peer, c.peer, election.epoch)).toBe(false);
    expect(d.lease.retire(d.state)).toBe(false);
    expect(await d.lease.vote(d.state, b.peer, election)).toBeUndefined();
    advance(VOTE_HOLD_MS);
    expect(d.lease.mayTransfer(host.peer, c.peer, election.epoch)).toBe(false);
    expect(d.lease.mayTransfer(host.peer, c.peer, election.epoch + 1)).toBe(true);
  });

  it('renews the incumbent after an ordered departure races the initial renewal, without installing a roster', async () => {
    const { nodes: [host, b, c, d, e], advance } = await electorate();
    advance(LEASE_MS + 1);
    host.state.mutationFrozen = true;
    const pending = host.lease.request(host.state, false)!;
    const staleVote = await c.lease.vote(c.state, host.peer, pending);
    host.lease.change(host.state, e.id, null, true);
    const request = host.lease.request(host.state, false)!;
    expect(await host.lease.collect(host.state, c.peer, staleVote!)).toBeUndefined();
    expect(await d.lease.vote(d.state, host.peer, { ...request, epoch: request.epoch + 1 })).toBeUndefined();
    const first = await b.lease.vote(b.state, host.peer, request);
    const second = await c.lease.vote(c.state, host.peer, request);
    expect(first && second).toBeDefined();
    expect(await host.lease.collect(host.state, b.peer, first!)).toBeUndefined();
    expect(await host.lease.collect(host.state, c.peer, second!)).toBe(request);
    expect(host.lease.isHeld(host.state)).toBe(true);
    expect(c.lease.voters.has(e.id)).toBe(true);
    expect(c.state.electorate?.version).toBe(1);
  });

  it('counts a replacement only in the new roster while the original session can still elect elsewhere', async () => {
    const { nodes: [a, b, c], advance } = await electorate();
    for (const n of [a, b, c]) {
      for (const uid of [...n.lease.voters.keys()].slice(3)) n.lease.change(n.state, uid, null, true);
    }
    const next = { ...b.state, selfPeerId: 'b-new' };
    let clock = 0;
    const replacement = new AuthorityLease(b.service, () => clock, () => clock);
    a.lease.change(a.state, b.id, next.selfPeerId);
    replacement.adopt(next, { electorate: a.state.electorate });
    expect(a.state.electorate?.previous).toContainEqual([b.id, 'b']);
    advance(VOTE_HOLD_MS + 50);
    clock += VOTE_HOLD_MS + 50;
    const election = b.lease.request(b.state, true)!;
    const vote = await c.lease.vote(c.state, b.peer, election);
    expect(await b.lease.collect(b.state, c.peer, vote!)).toBe(election);
    b.state.actingHostPeerId = b.peer;
    b.state.authorityEpoch = election.epoch;
    const renewal = a.lease.request(a.state, false)!;
    const sameUid = await replacement.vote(next, a.peer, renewal);
    expect(sameUid).toBeDefined();
    expect(await a.lease.collect(a.state, next.selfPeerId, sameUid!)).toBeUndefined();
    expect(a.lease.isHeld(a.state)).toBe(false);
    expect(b.lease.isHeld(b.state)).toBe(true);
  });

  it('disallows an isolated applicant from expanding its own electorate past the previous majority', async () => {
    const { nodes: [host, b, c, d, e] } = await electorate();
    const original = [host, b, c, d, e];
    const newVoters = await electorate();
    for (const node of original) {
      for (const added of newVoters.nodes) node.lease.change(node.state, added.id, 'new-' + added.peer);
    }
    expect(host.state.electorate?.previous).toEqual(original.map(v => [v.id, v.peer]));
    const request = host.lease.request(host.state, false)!;
    for (const added of newVoters.nodes) {
      added.state.selfPeerId = 'new-' + added.peer;
      added.lease.adopt(added.state, { electorate: host.state.electorate });
      const vote = await added.lease.vote(added.state, host.peer, request);
      expect(vote).toBeDefined();
      expect(await host.lease.collect(host.state, added.state.selfPeerId, vote!)).toBeUndefined();
    }
    expect(host.lease.currentCertificate()).toBeUndefined();
    const bVote = (await b.lease.vote(b.state, host.peer, request))!;
    const cVote = (await c.lease.vote(c.state, host.peer, request))!;
    expect(await host.lease.collect(host.state, b.peer, bVote)).toBeUndefined();
    expect(await host.lease.collect(host.state, c.peer, cVote)).toEqual(request);
  });

  it('keeps in-flight renewal ballots alive across overlapping renewals on high-RTT TURN links', async () => {
    const { nodes: [host, b, c], advance } = await electorate();
    // Issue ballot 1 at t=0, then issue ballot 2 after RENEW_MS while ballot 1's votes are still in flight.
    const first = host.lease.request(host.state, false)!;
    const b1 = (await b.lease.vote(b.state, host.peer, first))!;
    const c1 = (await c.lease.vote(c.state, host.peer, first))!;
    advance(950);
    const second = host.lease.request(host.state, false)!;
    expect(second).toBeDefined();
    expect(second.nonce).not.toBe(first.nonce);
    const b2 = (await b.lease.vote(b.state, host.peer, second))!;
    const c2 = (await c.lease.vote(c.state, host.peer, second))!;

    // Ballot 1's votes arrive at t=1150ms (after ballot 2 was already sent) and must still renew the lease.
    advance(200);
    expect(await host.lease.collect(host.state, b.peer, b1)).toBeUndefined();
    expect(await host.lease.collect(host.state, c.peer, c1)).toEqual(first);
    expect(host.lease.isHeld(host.state)).toBe(true);

    // Ballot 2's votes arrive next and monotonically extend the lease past ballot 1's expiry.
    advance(350);
    expect(await host.lease.collect(host.state, b.peer, b2)).toBeUndefined();
    expect(await host.lease.collect(host.state, c.peer, c2)).toEqual(second);
    advance(LEASE_MS - 1_200);
    expect(host.lease.isHeld(host.state)).toBe(true);
  });
});
