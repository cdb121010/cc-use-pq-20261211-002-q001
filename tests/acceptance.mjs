

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli } from './support.mjs';

const matrix = {
    cold: ['reference', 'normal', 'published'],
    trap: ['interrupted', 'bright', 'trapped'],
    ready: ['reference', 'bright', 'declined'],
    leaked: ['early', 'bright', 'unsafe-publication'],
    quiet: ['quiet', 'normal', 'incomplete'],
    shifted: ['shifted', 'normal', 'published'],
    altered: ['inaccurate', 'normal', 'incomplete'],
    overflow: ['overfull', 'normal', 'incomplete'],
};

async function wideCases(directory) {
    const paths = [];
    for (let index = 0; index < 16; index++) {
        const pixels = Array.from({ length: 32 }, (_, offset) => (11 + index * 7 + offset * 3) % 251);
        const path = join(directory, 'tile-' + index + '.json');
        await writeFile(path, JSON.stringify({
            schema: 1,
            name: 'tile-' + index,
            pixels,
            limit: pixels.reduce((sum, pixel) => sum + pixel, 0) + (index % 2 === 0 ? 1 : 0),
            slot: (index % 40) + 1,
        }));
        paths.push(path);
    }
    return paths;
}

function must(...command) {
    const { status, data, error } = cli(...command);
    assert.equal(status, 0, JSON.stringify(error));
    return data;
}

function observe(directory, choice) {    const [artifact, input, expected] = matrix[choice];
    const attempt = must('run', '--store', directory, '--artifact', artifact,
        '--case', 'fixtures/' + input + '.json', '--metrics');
    const observer = must('inspect', '--store', directory, attempt.id);
    const recheck = must('verify', '--store', directory, attempt.id);
    assert.equal(attempt.status, expected);
    assert.ok(attempt.metrics.processPeakKiB < 128 * 1024, '采集进程 RSS 超过 128 MiB');
    assert.ok(attempt.metrics.persistedBytes < 64 * 1024, '单次台架证物超出 64 KiB');
    assert.equal(recheck.verified, true);
    assert.equal(recheck.status, expected);
    assert.equal(attempt.sha256, observer.module.sha256);
    assert.equal(observer.report.observations[0].locationVerified, true);
    const after = must('inspect', '--store', directory, attempt.id, '--region', 'published');
    const record = {
        choice,
        id: attempt.id,
        artifactDigest: attempt.sha256,
        status: attempt.status,
        terminal: attempt.terminal.kind,
        terminalCause: attempt.terminal.reason ?? attempt.terminal.value,
        terminalAt: attempt.terminal.frames?.[0]?.offset ?? null,
        stages: attempt.order,
        firstAt: observer.report.observations[0].frames[0].offset,
        observations: observer.report.observations.length,
        peakKiB: attempt.metrics.processPeakKiB,
        persistedBytes: attempt.metrics.persistedBytes,
        publishedBytes: after.after,
        qualified: attempt.qualified,
        issues: attempt.issues.map(({ code }) => code),
    };
    console.log('OBSERVED ' + JSON.stringify(record));
    return attempt;
}

const directory = await mkdtemp(join(tmpdir(), 'specimen-accept-'));
try {
    const selection = process.argv[2];
    if (selection === 'deadline') {
        const blocked = cli('run', '--store', directory, '--artifact', 'stalled',
            '--case', 'fixtures/normal.json', '--timeout-ms', '160');
        assert.equal(blocked.status, 1);
        assert.equal(blocked.error.error, 'execution-timeout');
        console.log('OBSERVED ' + JSON.stringify({ choice: selection, status: blocked.error.error,
            sealed: false, next: observe(directory, 'cold').status }));
    } else if (selection === 'boundary') {
        const result = must('sweep', '--store', directory, '--artifact', 'reference', '--case',
            'fixtures/normal.json', '--radius', '1');
        const analog = must('sweep', '--store', directory, '--artifact', 'early', '--case',
            'fixtures/normal.json', '--radius', '1');
        assert.equal(result.status, 'observed-crossing');
        assert.equal(analog.status, 'failed-boundary-check');
        console.log('OBSERVED ' + JSON.stringify({ choice: selection,
            reference: result.status, alternative: analog.status,
            threshold: result.boundaries.map(({ firstPublished }) => firstPublished),
            unprovenLimits: analog.uncertain }));
    } else if (selection === 'session') {
        const attempt = must('session', '--store', directory, '--artifact', 'interrupted',
            '--case', 'fixtures/session-first.json', '--case', 'fixtures/session-second.json',
            '--on-trap', 'continue', '--metrics');
        assert.deepEqual(attempt.outcome, { endedBy: 'completed', trappedAt: 1, ran: 2, requested: 2 });
        assert.deepEqual(attempt.issued, [2]);
        assert.deepEqual(attempt.refused, [1]);
        assert.equal(attempt.verdicts[0].status, 'trapped');
        assert.equal(attempt.verdicts[1].status, 'published');
        assert.equal(attempt.verdicts[1].provenance.draft, 'fresh');
        assert.ok(attempt.metrics.processPeakKiB < 128 * 1024, '会话进程 RSS 超过 128 MiB');
        assert.ok(attempt.metrics.persistedBytes <= 96 * 1024, '会话证物超出 96 KiB');
        const first = must('inspect', '--store', directory, attempt.id, '--round', '1');
        const second = must('inspect', '--store', directory, attempt.id, '--round', '2');
        assert.equal(first.summary.status, 'trapped');
        assert.equal(second.summary.status, 'published');
        const boundary = must('inspect', '--store', directory, attempt.id, '--round', '2', '--region', 'draft');
        assert.equal(boundary.before, boundary.after);
        assert.equal(boundary.baseline, boundary.before);
        assert.equal(boundary.changes.length, 0);
        const publication = must('inspect', '--store', directory, attempt.id, '--round', '2',
            '--region', 'published');
        assert.equal(publication.before, '0'.repeat(32));
        assert.notEqual(publication.after, publication.before);
        const recheck = must('verify', '--store', directory, attempt.id);
        assert.equal(recheck.verified, true);
        assert.deepEqual(recheck.issued, [2]);
        const cold = must('run', '--store', directory, '--artifact', 'interrupted',
            '--case', 'fixtures/session-second.json');
        const contrasted = must('compare', '--store', directory, attempt.id, cold.id, '--left-round', '2');
        assert.equal(contrasted.left.round, 2);
        assert.equal(contrasted.right.round, 1);
        assert.notEqual(contrasted.boundaries.left.baseline.draft, contrasted.boundaries.right.baseline.draft);
        const replayed = must('replay', '--store', directory, attempt.id);
        assert.equal(replayed.exact, true);
        console.log('OBSERVED ' + JSON.stringify({ choice: selection, id: attempt.id,
            outcome: attempt.outcome, issued: attempt.issued, refused: attempt.refused,
            reusedDraftUnchanged: boundary.changes.length === 0,
            persistedBytes: attempt.metrics.persistedBytes, peakKiB: attempt.metrics.processPeakKiB }));
    } else if (selection !== undefined) {
        assert.ok(Object.hasOwn(matrix, selection), '未知验收工况');
        observe(directory, selection);
    } else {
        const old = observe(directory, 'ready');
        const leaked = observe(directory, 'leaked');
        const trap = observe(directory, 'trap');
        const good = observe(directory, 'cold');
        const relocated = observe(directory, 'shifted');
        const gap = observe(directory, 'quiet');
        const bad = observe(directory, 'altered');
        observe(directory, 'overflow');
        const wrong = must('compare', '--store', directory, old.id, leaked.id);
        const contained = must('compare', '--store', directory, old.id, trap.id);
        const unchanged = must('compare', '--store', directory, good.id, relocated.id);
        const absent = must('compare', '--store', directory, good.id, gap.id);
        const varied = must('compare', '--store', directory, good.id, bad.id);
        assert.equal(wrong.result.publicationChanged, true);
        assert.equal(contained.result.publicationChanged, false);
        assert.equal(unchanged.result.status, 'equivalent-observations');
        assert.equal(unchanged.result.locationChanged, true);
        assert.equal(absent.result.fullEvidence, false);
        assert.equal(varied.result.firstBytesDifference.stage, 'published');
        const verifiedReplay = must('replay', '--store', directory, relocated.id);
        assert.equal(verifiedReplay.exact, true);
        console.log('COMPARISON ' + JSON.stringify({
            unsafe: wrong.result.status, contained: contained.result.status, relocated: unchanged.result.status,
            lacking: absent.result.status, altered: varied.result.status,
        }));
        const blocked = cli('run', '--store', directory, '--artifact', 'stalled',
            '--case', 'fixtures/normal.json', '--timeout-ms', '160');
        assert.equal(blocked.status, 1);
        assert.equal(blocked.error.error, 'execution-timeout');
        console.log('OBSERVED ' + JSON.stringify({ choice: 'deadline', status: blocked.error.error, sealed: false }));
        const sweep = must('sweep', '--store', directory, '--artifact', 'reference',
            '--case', 'fixtures/normal.json', '--radius', '1');
        assert.equal(sweep.status, 'observed-crossing');
        assert.equal(sweep.boundaries[0].firstPublished, 73);
        const analog = must('sweep', '--store', directory, '--artifact', 'early', '--case',
            'fixtures/normal.json', '--radius', '1');
        assert.equal(analog.status, 'failed-boundary-check');
        console.log('OBSERVED ' + JSON.stringify({ choice: 'boundary', reference: sweep.status,
            alternative: analog.status, threshold: [73], unprovenLimits: analog.uncertain }));
        const session = must('session', '--store', directory, '--artifact', 'interrupted',
            '--case', 'fixtures/session-first.json', '--case', 'fixtures/session-second.json',
            '--on-trap', 'continue', '--metrics');
        assert.deepEqual(session.issued, [2]);
        assert.deepEqual(session.refused, [1]);
        assert.equal(session.verdicts[1].status, 'published');
        assert.ok(session.metrics.persistedBytes <= 96 * 1024, '会话证物超出 96 KiB');
        const boundaryRound = must('inspect', '--store', directory, session.id, '--round', '2',
            '--region', 'draft');
        assert.equal(boundaryRound.before, session.rounds > 0 ? boundaryRound.after : boundaryRound.after);
        assert.equal(boundaryRound.baseline, boundaryRound.before);
        const sessionReplay = must('replay', '--store', directory, session.id);
        assert.equal(sessionReplay.exact, true);
        const wideArgs = ['session', '--store', directory, '--artifact', 'reference', '--metrics'];
        for (const path of await wideCases(directory)) wideArgs.push('--case', path);
        const wide = must(...wideArgs);
        assert.equal(wide.outcome.requested, 16);
        assert.equal(wide.outcome.ran, 16);
        assert.ok(wide.metrics.persistedBytes <= 96 * 1024, '16 轮会话证物超出 96 KiB');
        assert.ok(wide.metrics.processPeakKiB < 128 * 1024, '16 轮会话进程 RSS 超过 128 MiB');
        const wideRound = must('inspect', '--store', directory, wide.id, '--round', '16', '--region', 'input');
        assert.equal(wideRound.round, 16);
        assert.equal(wideRound.before.length, 64);
        console.log('OBSERVED ' + JSON.stringify({ choice: 'session', id: session.id,
            outcome: session.outcome, issued: session.issued, refused: session.refused,
            reusedDraftUnchanged: boundaryRound.changes.length === 0,
            persistedBytes: session.metrics.persistedBytes, peakKiB: session.metrics.processPeakKiB,
            wideRounds: wide.outcome.ran, widePersistedBytes: wide.metrics.persistedBytes }));
    }
    assert.ok(process.resourceUsage().maxRSS < 128 * 1024, '验收驱动 RSS 超过 128 MiB');
} finally {
    await rm(directory, { recursive: true, force: true });
}


