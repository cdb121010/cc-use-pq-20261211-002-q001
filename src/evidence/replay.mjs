
import { localArtifact, execute, executeSession } from '../lab/run.mjs';
import { verifyAny, summarize, summarizeSession, summarizeRound } from './bundle.mjs';
import { compareVerified } from './compare.mjs';
import { digestBytes, same } from './canonical.mjs';
import { insist } from '../protocol.mjs';

function runtimeNow() {
    return {
        node: process.versions.node,
        v8: process.versions.v8,
        architecture: process.arch,
    };
}

export async function replayBundle(value, { timeoutMs } = {}) {
    const source = verifyAny(value);
    const { bundle: stored } = source;
    const available = localArtifact(stored.origin.artifact);
    insist(digestBytes(available) === stored.origin.sha256, 'artifact-changed',
        '当前台架构件与归档原件不同，无法代替该原件运行。');
    insist(same(runtimeNow(), stored.runtime), 'runtime-changed', '当前运行时与归档所用版本不一致。');
    if (source.kind === 'session') {
        const rerun = await executeSession({
            artifact: stored.origin.artifact,
            scenarios: stored.rounds.map((entry) => entry.input),
            timeoutMs,
            onTrap: stored.policy,
        });
        const shared = rerun.rounds.length === stored.rounds.length
            && rerun.rounds.every((entry, index) =>
                entry.inputFingerprint === stored.rounds[index].inputFingerprint);
        return {
            exact: rerun.id === stored.id,
            stored: summarizeSession(stored),
            rerun: summarizeSession(rerun),
            rounds: stored.rounds.map((entry, index) => {
                const other = rerun.rounds[index];
                return other
                    ? {
                        round: index + 1,
                        sameInput: entry.inputFingerprint === other.inputFingerprint,
                        sameBoundary: same(entry.capture, other.capture),
                        summary: summarizeRound(stored, index + 1),
                    }
                    : { round: index + 1, sameInput: false, sameBoundary: false, summary: summarizeRound(stored, index + 1) };
            }),
            sharedInputs: shared,
        };
    }
    const rerun = await execute({ artifact: stored.origin.artifact, scenario: stored.input, timeoutMs });
    return {
        exact: rerun.id === stored.id,
        stored: summarize(stored),
        rerun: summarize(rerun),
        comparison: compareVerified(stored, rerun),
    };
}
