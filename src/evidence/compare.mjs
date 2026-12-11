
import { insist } from '../protocol.mjs';
import { same } from './canonical.mjs';
import { verifyBundle, deriveRound } from './bundle.mjs';

function firstDifference(left, right, key) {
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
        const a = left[index];
        const b = right[index];
        if (!a || !b || a[key] !== b[key]) {
            return { ordinal: index + 1, left: a?.[key] ?? null, right: b?.[key] ?? null };
        }
    }
    return null;
}

function firstDataChange(left, right) {
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
        const a = left[index];
        const b = right[index];
        if (a.mark !== b.mark) break;
        if (a.bytes !== b.bytes) {
            return { ordinal: index + 1, stage: a.mark, left: a.bytes, right: b.bytes };
        }
    }
    return null;
}

function site(point) {
    return point?.locationVerified ? point.frames[0] : null;
}

function stageSamples(left, right) {
    const result = [];
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
        const a = left[index];
        const b = right[index];
        if (a.mark !== b.mark) break;
        result.push({ ordinal: index + 1, mark: a.mark, left: site(a), right: site(b) });
    }
    return result;
}

function terminalKey(terminal) {
    return terminal.kind === 'returned'
        ? { kind: terminal.kind, value: terminal.value }
        : { kind: terminal.kind, reason: terminal.reason };
}

export function compareBundles(a, b) {
    const { bundle: left } = verifyBundle(a);
    const { bundle: right } = verifyBundle(b);
    return compareVerified(left, right);
}

export function compareVerified(left, right) {
    const comparableInput = left.inputFingerprint === right.inputFingerprint;
    const comparableRuntime = same(left.runtime, right.runtime);
    const reasons = [];
    if (!comparableInput) reasons.push('different-input');
    if (!comparableRuntime) reasons.push('different-runtime');
    const context = {
        left: { id: left.id, artifact: left.origin.artifact, status: left.report.status },
        right: { id: right.id, artifact: right.origin.artifact, status: right.report.status },
        artifactChanged: left.origin.sha256 !== right.origin.sha256,
        comparable: reasons.length === 0,
        reasons,
    };
    if (reasons.length) return { ...context, result: null };
    const start = left.report.observations;
    const end = right.report.observations;
    const stage = firstDifference(start, end, 'mark');
    const content = firstDataChange(start, end);
    const terminal = !same(terminalKey(left.report.terminal), terminalKey(right.report.terminal));
    const publicationChanged = !same(left.report.afterPublication, right.report.afterPublication);
    const memoryChanged = !same(left.report.changes, right.report.changes);
    const fullEvidence = left.report.qualified && right.report.qualified;
    const locationChanged = stageSamples(start, end).some((item) => !same(item.left, item.right));
    return {
        ...context,
        result: {
            status: stage || content || terminal || publicationChanged || memoryChanged || left.report.status !== right.report.status
                ? 'diverged' : fullEvidence ? 'equivalent-observations' : 'insufficient-evidence',
            fullEvidence,
            stageDifference: stage,
            firstBytesDifference: content,
            terminalChanged: terminal,
            publicationChanged,
            memoryChanged,
            locationChanged,
            sharedStageSites: stageSamples(start, end),
        },
    };
}

function selectRound(source, ordinal) {
    if (source.kind === 'session') {
        const entry = source.bundle.rounds[ordinal - 1];
        insist(entry, 'not-found', '证物中找不到该轮次。', { round: ordinal });
        return {
            round: ordinal,
            bundle: {
                id: source.bundle.id,
                origin: source.bundle.origin,
                runtime: source.bundle.runtime,
                input: entry.input,
                inputFingerprint: entry.inputFingerprint,
                capture: entry.capture,
                report: deriveRound(source.bundle, source.module, ordinal),
            },
            boundary: {
                round: ordinal,
                baseline: entry.capture.baseline,
                before: entry.capture.before,
                after: entry.capture.after,
            },
        };
    }
    insist(ordinal === 1, 'not-found', '单轮证物只有一轮。', { round: ordinal });
    return {
        round: 1,
        bundle: source.bundle,
        boundary: {
            round: 1,
            baseline: source.bundle.capture.baseline,
            before: source.bundle.capture.before,
            after: source.bundle.capture.after,
        },
    };
}

/*
 * Compare one selected round from each side. Both sides are reduced to a
 * round-shaped bundle first, so a session round and a cold single run can be
 * checked against each other. The result carries each side's before/after
 * boundary; provenance differences survive even when the bytes match.
 */
export function compareSelected(left, right, leftRound = 1, rightRound = 1) {
    const a = selectRound(left, leftRound);
    const b = selectRound(right, rightRound);
    const base = compareVerified(a.bundle, b.bundle);
    return {
        ...base,
        left: { ...base.left, round: a.round },
        right: { ...base.right, round: b.round },
        boundaries: { left: a.boundary, right: b.boundary },
        provenance: {
            left: a.bundle.report.provenance,
            right: b.bundle.report.provenance,
            differs: !same(a.bundle.report.provenance, b.bundle.report.provenance),
        },
    };
}
