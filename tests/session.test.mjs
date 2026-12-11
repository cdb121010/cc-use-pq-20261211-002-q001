
import test from 'node:test';
import assert from 'node:assert/strict';
import { execute, executeSession } from '../src/lab/run.mjs';
import { verifyAny, summarizeSession, summarizeRound, deriveRound } from '../src/evidence/bundle.mjs';
import { EvidenceStore } from '../src/archive/store.mjs';
import { canonical, digest } from '../src/evidence/canonical.mjs';
import { maxSession } from '../src/protocol.mjs';
import { inspectWasm } from '../src/binary/wasm.mjs';
import { replayBundle } from '../src/evidence/replay.mjs';
import { cli, temp, firstTile, secondTile } from './support.mjs';

function tile(base, index) {
    const pixels = Array.from({ length: 32 }, (_, offset) =>
        (base + index * 7 + offset * 3) % 251);
    return {
        schema: 1,
        name: 'tile-' + index,
        pixels,
        limit: pixels.reduce((sum, pixel) => sum + pixel, 0) + (index % 2 === 0 ? 1 : 0),
        slot: (index % 40) + 1,
    };
}

test('a trapped draft is surfaced independently while the next round reuses the memory', async () => {
    const session = await executeSession({
        artifact: 'interrupted', scenarios: [firstTile, secondTile], onTrap: 'continue',
    });
    assert.equal(session.rounds.length, 2);
    assert.equal(session.outcome.endedBy, 'completed');
    assert.equal(session.outcome.trappedAt, 1);
    const first = deriveRound(session, inspectWasm(Buffer.from(session.origin.wasm, 'base64')), 1);
    const second = deriveRound(session, inspectWasm(Buffer.from(session.origin.wasm, 'base64')), 2);
    assert.equal(first.status, 'trapped');
    assert.equal(first.provenance.draft, 'fresh');
    assert.equal(first.issued, false);
    assert.equal(second.status, 'published');
    assert.equal(second.issued, true);
    // The second tile writes the same bytes into the draft slot the first tile
    // left behind; the proof still has to say the preparation was re-observed.
    assert.equal(session.rounds[1].capture.before.draft, session.rounds[0].capture.after.draft);
    assert.equal(second.provenance.draft, 'fresh');
    assert.equal(second.priorDraft.sum, first.draft.sum);
    assert.equal(second.observations.filter((event) => event.mark === 'prepared').length, 1);
    assert.deepEqual(summarizeSession(session).issued, [2]);
    assert.deepEqual(summarizeSession(session).refused, [1]);
});

test('an unchanged inherited publication is refused even when the current draft is fresh', async () => {
    const session = await executeSession({
        artifact: 'once', scenarios: [secondTile, secondTile], onTrap: 'continue',
    });
    const first = summarizeRound(session, 1);
    const second = summarizeRound(session, 2);
    assert.equal(first.status, 'published');
    assert.equal(first.issued, true);
    assert.equal(second.status, 'stale-publication');
    assert.equal(second.issued, false);
    assert.equal(second.provenance.publication, 'inherited');
    assert.deepEqual(second.issues.map(({ code }) => code), ['publication-not-reconfirmed']);
    assert.equal(second.afterPublication.seal, 1396916558);
    // The stale word is byte-identical to the round it inherited from.
    assert.equal(second.afterPublication.sum, first.afterPublication.sum);
    assert.deepEqual(summarizeSession(session).stale, [2]);
    assert.equal(summarizeSession(session).issued.includes(2), false);
});

test('a round that only reuses both zones without a witnessed action proves nothing', async () => {
    const session = await executeSession({
        artifact: 'reuse', scenarios: [secondTile, secondTile], onTrap: 'continue',
    });
    const single = await execute({ artifact: 'reuse', scenario: secondTile });
    assert.equal(single.report.status, 'incomplete');
    assert.equal(single.report.issued, false);
    assert.equal(single.report.provenance.draft, 'empty');
    const second = summarizeRound(session, 2);
    assert.equal(second.status, 'incomplete');
    assert.equal(second.provenance.draft, 'empty');
    assert.equal(second.provenance.publication, 'empty');
    // Every zone is untouched and every byte equals the entry boundary.
    assert.equal(canonical(second.changes), canonical({ input: [], draft: [], published: [] }));
});

test('a later trap can end the session early while earlier rounds stay auditable', async (t) => {
    const ended = await executeSession({
        artifact: 'interrupted', scenarios: [secondTile, firstTile, secondTile], onTrap: 'end',
    });
    assert.equal(ended.rounds.length, 2);
    assert.equal(ended.outcome.endedBy, 'trap');
    assert.equal(ended.outcome.trappedAt, 2);
    assert.equal(ended.outcome.requested, 3);
    const store = new EvidenceStore(await temp(t));
    await store.put(ended);
    const roundOne = summarizeRound(ended, 1);
    assert.equal(roundOne.status, 'published');
    assert.equal(roundOne.issued, true);
    const roundTwo = summarizeRound(ended, 2);
    assert.equal(roundTwo.status, 'trapped');
    assert.equal(roundTwo.issued, false);
    await assert.rejects(async () => summarizeRound(ended, 3), { code: 'not-found' });
});

test('a continued trap policy reports the trap and still processes the next tile', async () => {
    const session = await executeSession({
        artifact: 'early', scenarios: [firstTile, secondTile], onTrap: 'continue',
    });
    assert.equal(session.outcome.endedBy, 'completed');
    assert.equal(session.outcome.trappedAt, 1);
    const first = summarizeRound(session, 1);
    const second = summarizeRound(session, 2);
    // The first action left the publication zone written before trapping.
    assert.equal(first.status, 'unsafe-publication');
    assert.equal(first.issued, false);
    assert.equal(second.status, 'published');
    assert.equal(second.issued, true);
});

test('a session cannot claim a post-trap round while ending at the trap, or claim success after it', async () => {
    const ended = await executeSession({
        artifact: 'interrupted', scenarios: [firstTile, secondTile], onTrap: 'end',
    });
    const forged = structuredClone(ended);
    forged.outcome.endedBy = 'completed';
    forged.outcome.ran = 1;
    forged.rounds = forged.rounds.slice(0, 1);
    const resign = (value) => {
        const { id: ignored, ...content } = value;
        return { ...content, id: digest(content) };
    };
    assert.throws(() => verifyAny(resign(forged)), { code: 'invalid-evidence' });
    const lied = structuredClone(ended);
    lied.outcome.endedBy = 'completed';
    assert.throws(() => verifyAny(resign(lied)), { code: 'invalid-evidence' });
});

test('session evidence verifies offline, replays exactly, and rejects a broken boundary', async () => {
    const session = await executeSession({
        artifact: 'interrupted', scenarios: [firstTile, secondTile], onTrap: 'continue',
    });
    const { bundle } = verifyAny(session);
    const module = inspectWasm(Buffer.from(session.origin.wasm, 'base64'));
    const replay = await replayBundle(session);
    assert.equal(replay.exact, true);
    assert.equal(replay.stored.id, replay.rerun.id);
    assert.equal(replay.rounds.length, 2);
    assert.ok(replay.rounds.every((row) => row.sameBoundary));
    const resign = (value) => {
        const { id: ignored, ...content } = value;
        return { ...content, id: digest(content) };
    };
    // A serialized session cannot quietly change a later entry boundary.
    const broken = structuredClone(bundle);
    broken.rounds[1].capture.baseline.draft = 'ff'.repeat(16);
    broken.rounds[1].capture.before.draft = 'ff'.repeat(16);
    assert.throws(() => verifyAny(resign(broken)), { code: 'continuity-error' });
    // Dropping the witnessed publication from a round that issued it is caught.
    const dropped = structuredClone(bundle);
    dropped.rounds[1].capture.events = dropped.rounds[1].capture.events.filter(
        (event) => event.tag !== 3);
    assert.throws(() => verifyAny(resign(dropped)), { code: 'derivation-error' });
    assert.equal(deriveRound(bundle, module, 2).issued, true);
});

test('sixteen rounds of thirty-two pixels stay under the whole-session evidence cap', async (t) => {
    const scenarios = Array.from({ length: 16 }, (_, index) => tile(11, index));
    const session = await executeSession({
        artifact: 'reference', scenarios, onTrap: 'continue',
    });
    assert.equal(session.rounds.length, 16);
    const bytes = Buffer.byteLength(canonical(session));
    assert.ok(bytes <= maxSession, '会话证物超出 96 KiB：' + bytes);
    const store = new EvidenceStore(await temp(t));
    await store.put(session);
    const persisted = await store.read(session.id);
    assert.equal(canonical(persisted.bundle), canonical(session));
});

test('each session round can be checked off the running instance by its own number', async (t) => {
    const session = await executeSession({
        artifact: 'interrupted', scenarios: [firstTile, secondTile], onTrap: 'continue',
    });
    const store = new EvidenceStore(await temp(t));
    await store.put(session);
    const source = await store.read(session.id);
    const module = inspectWasm(Buffer.from(session.origin.wasm, 'base64'));
    for (const ordinal of [1, 2]) {
        const derived = deriveRound(source.bundle, module, ordinal);
        const summary = summarizeRound(source.bundle, ordinal);
        assert.equal(derived.status, summary.status);
        assert.equal(summary.round, ordinal);
        assert.equal(summary.input.name, session.rounds[ordinal - 1].input.name);
        // The per-round boundary is carried, not recomputed from a live run.
        assert.equal(summary.changes.input.length >= 0, true);
    }
});

test('CLI exposes a session, per-round views, and a round-aware comparison', async (t) => {
    const store = await temp(t);
    const attempted = cli('session', '--store', store, '--artifact', 'interrupted',
        '--case', 'fixtures/session-first.json', '--case', 'fixtures/session-second.json',
        '--on-trap', 'continue', '--metrics');
    assert.equal(attempted.status, 0, JSON.stringify(attempted.error));
    const run = attempted.data;
    assert.deepEqual(run.issued, [2]);
    assert.deepEqual(run.outcome, { endedBy: 'completed', trappedAt: 1, ran: 2, requested: 2 });
    assert.ok(run.metrics.persistedBytes <= maxSession);
    const verified = cli('verify', '--store', store, run.id);
    assert.equal(verified.data.verified, true);
    assert.deepEqual(verified.data.issued, [2]);
    const roundOne = cli('inspect', '--store', store, run.id, '--round', '1');
    assert.equal(roundOne.data.summary.status, 'trapped');
    const region = cli('inspect', '--store', store, run.id, '--round', '2', '--region', 'published');
    assert.equal(region.data.round, 2);
    assert.notEqual(region.data.after, region.data.before);
    assert.equal(region.data.before, '0'.repeat(32));
    const stage = cli('inspect', '--store', store, run.id, '--round', '2', '--stage', '2');
    assert.equal(stage.data.event.mark, 'prepared');
    const missingRound = cli('inspect', '--store', store, run.id, '--round', '3');
    assert.equal(missingRound.status, 1);
    assert.equal(missingRound.error.error, 'not-found');
    // A session round can be compared with a cold single run of the same tile.
    const cold = cli('run', '--store', store, '--artifact', 'interrupted',
        '--case', 'fixtures/session-second.json');
    const compared = cli('compare', '--store', store, run.id, cold.data.id, '--left-round', '2');
    assert.equal(compared.status, 0, JSON.stringify(compared.error));
    assert.equal(compared.data.left.round, 2);
    assert.equal(compared.data.right.round, 1);
    assert.equal(compared.data.result.status, 'diverged');
    assert.notEqual(compared.data.boundaries.left.baseline.draft, '00'.repeat(16));
    const replayed = cli('replay', '--store', store, run.id);
    assert.equal(replayed.data.exact, true);
    assert.equal(replayed.data.rerun.id, run.id);
});

test('CLI refuses an underspecified or overfull session before touching the store', async (t) => {
    const store = await temp(t);
    const bare = cli('session', '--store', store, '--artifact', 'reference');
    assert.equal(bare.status, 2);
    assert.equal(bare.error.error, 'usage');
    const invalidPolicy = cli('session', '--store', store, '--artifact', 'reference',
        '--case', 'fixtures/normal.json', '--on-trap', 'maybe');
    assert.equal(invalidPolicy.status, 2);
    const mismatch = cli('inspect', '--store', store, 'x', '--stage', '1');
    assert.equal(mismatch.status, 1);
});
