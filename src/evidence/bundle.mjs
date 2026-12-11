
import { inspectWasm } from '../binary/wasm.mjs';
import { normalizeCase, experimentalInput } from '../lab/case.mjs';
import {
    shape, insist, shaFormat, maxBinary, maxBundle, maxSession, maxRounds,
    statuses, trapPolicies, draftProvenance, publicationProvenance, integer,
} from '../protocol.mjs';
import { canonical, base64Bytes, digest, same } from './canonical.mjs';
import { interpret } from './interpret.mjs';

function runtimeInfo(value) {
    shape(value, ['node', 'v8', 'architecture'], [], '执行环境', 'invalid-evidence');
    for (const key of Object.keys(value)) {
        insist(typeof value[key] === 'string' && /^[A-Za-z0-9_.+-]{1,48}$/u.test(value[key]),
            'invalid-evidence', '执行环境字段无效。', { key });
    }
    return { node: value.node, v8: value.v8, architecture: value.architecture };
}

function artifactName(value) {
    insist(typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(value),
        'invalid-evidence', '构件标签无效。');
    return value;
}

function originInfo(artifact, module, binary) {
    return {
        artifact: artifactName(artifact),
        wasm: binary.toString('base64'),
        sha256: module.sha256,
    };
}

function readOrigin(value) {
    shape(value, ['artifact', 'wasm', 'sha256'], [], '构件凭证', 'invalid-evidence');
    const binary = base64Bytes(value.wasm, maxBinary, '原始构件字节');
    const module = inspectWasm(binary);
    insist(module.sha256 === value.sha256, 'integrity-error', '构件指纹与原始字节不符。');
    return { origin: { artifact: artifactName(value.artifact), wasm: value.wasm, sha256: value.sha256 }, module, binary };
}

export function buildBundle({ artifact, module, binary, input, runtime, capture }) {
    const origin = originInfo(artifact, module, binary);
    const payload = {
        schema: 1,
        origin,
        runtime: runtimeInfo(runtime),
        input,
        inputFingerprint: digest(experimentalInput(input)),
        capture,
    };
    const report = interpret({ capture, module, input });
    const content = { ...payload, report };
    const bundle = { id: digest(content), ...content };
    insist(Buffer.byteLength(canonical(bundle)) <= maxBundle, 'invalid-evidence', '证物超过封存大小上限。');
    return bundle;
}

export function verifyBundle(value) {
    shape(value, ['id', 'schema', 'origin', 'runtime', 'input', 'inputFingerprint', 'capture', 'report'],
        [], '封存证物', 'invalid-evidence');
    insist(value.schema === 1 && shaFormat(value.id), 'invalid-evidence', '封存标识或版本无效。');
    const { id, ...content } = value;
    insist(digest(content) === id, 'integrity-error', '封存内容与标识不匹配。');
    const { origin, module, binary } = readOrigin(value.origin);
    const input = normalizeCase(value.input);
    insist(same(input, value.input), 'invalid-evidence', '工况编码不是规范形式。');
    const computed = buildBundle({
        artifact: origin.artifact,
        capture: value.capture,
        binary, module, input, runtime: value.runtime,
    });
    insist(computed.inputFingerprint === value.inputFingerprint, 'integrity-error', '工况指纹不符。');
    insist(same(computed.report, value.report), 'derivation-error', '封存结论与原始记录不一致。');
    insist(computed.id === id, 'integrity-error', '封存标识无法复算。');
    return { bundle: computed, module, binary, kind: 'round' };
}

function roundCapture(value) {
    shape(value, ['initial', 'baseline', 'before', 'after', 'events', 'terminal'],
        [], '单轮执行记录', 'invalid-evidence');
    insist(typeof value.initial === 'boolean', 'invalid-evidence', '执行记录缺少初始状态标志。');
    return value;
}

function summarizeRounds(entries) {
    const rounds = entries.map(({ ordinal, report }) => ({
        ordinal,
        status: report.status,
        qualified: report.qualified,
        issued: report.issued,
        draft: report.provenance.draft,
        publication: report.provenance.publication,
        terminal: report.terminal.kind === 'returned'
            ? { kind: 'returned', value: report.terminal.value }
            : { kind: report.terminal.kind, reason: report.terminal.reason },
    }));
    const issued = rounds.filter((row) => row.issued).map((row) => row.ordinal);
    const refused = rounds.filter((row) => !row.qualified).map((row) => row.ordinal);
    const stale = rounds.filter((row) => row.status === 'stale-publication').map((row) => row.ordinal);
    const unsafe = rounds.filter((row) => row.status === 'unsafe-publication').map((row) => row.ordinal);
    return { verdicts: rounds, issued, refused, stale, unsafe };
}

export function buildSession({ artifact, module, binary, runtime, policy, rounds, outcome }) {
    const origin = originInfo(artifact, module, binary);
    const entries = rounds.map((entry, index) => {
        const input = normalizeCase(entry.input);
        insist(same(input, entry.input), 'invalid-evidence', '工况编码不是规范形式。');
        return {
            ordinal: index + 1,
            input,
            inputFingerprint: digest(experimentalInput(input)),
            capture: entry.capture,
        };
    });
    const derived = entries.map((entry) => ({
        ...entry,
        report: interpret({ capture: entry.capture, module, input: entry.input }),
    }));
    const content = {
        schema: 1,
        kind: 'session',
        origin,
        runtime: runtimeInfo(runtime),
        policy,
        outcome,
        rounds: entries,
        summary: summarizeRounds(derived),
    };
    const bundle = { id: digest(content), ...content };
    insist(Buffer.byteLength(canonical(bundle)) <= maxSession, 'invalid-evidence', '会话证物超过封存大小上限。');
    return bundle;
}

function readOutcome(value) {
    shape(value, ['endedBy', 'trappedAt', 'ran', 'requested'], [], '会话结局', 'invalid-evidence');
    insist(['completed', 'trap', 'interrupted'].includes(value.endedBy),
        'invalid-evidence', '会话结局类型无效。');
    insist(value.trappedAt === null || (Number.isInteger(value.trappedAt) && value.trappedAt >= 1),
        'invalid-evidence', '陷阱轮次无效。');
    integer(value.ran, 0, maxRounds, '实际轮数', 'invalid-evidence');
    integer(value.requested, 0, maxRounds, '请求轮数', 'invalid-evidence');
    insist(value.ran === value.requested || value.endedBy !== 'completed',
        'invalid-evidence', '会话结局与轮数不一致。');
    return { endedBy: value.endedBy, trappedAt: value.trappedAt, ran: value.ran, requested: value.requested };
}

export function deriveRound(bundle, module, ordinal) {
    const entry = bundle.rounds[ordinal - 1];
    insist(entry, 'not-found', '会话中找不到该轮次。', { round: ordinal });
    return interpret({ capture: entry.capture, module, input: entry.input });
}

export function verifySession(value) {
    shape(value, ['id', 'schema', 'kind', 'origin', 'runtime', 'policy', 'outcome', 'rounds', 'summary'],
        [], '会话证物', 'invalid-evidence');
    insist(value.schema === 1 && value.kind === 'session' && shaFormat(value.id),
        'invalid-evidence', '会话标识或版本无效。');
    const { id, ...content } = value;
    insist(digest(content) === id, 'integrity-error', '会话内容与标识不匹配。');
    const { origin, module, binary } = readOrigin(value.origin);
    const runtime = runtimeInfo(value.runtime);
    insist(trapPolicies.includes(value.policy), 'invalid-evidence', '会话陷阱策略无效。');
    const outcome = readOutcome(value.outcome);
    insist(Array.isArray(value.rounds) && value.rounds.length >= 1 && value.rounds.length <= maxRounds,
        'invalid-evidence', '会话轮次数量无效。');
    insist(value.rounds.length === outcome.ran, 'invalid-evidence', '会话结局轮数与记录不符。');
    const entries = [];
    let priorAfter = null;
    let trappedRound = null;
    for (const [index, raw] of value.rounds.entries()) {
        shape(raw, ['ordinal', 'input', 'inputFingerprint', 'capture'], [], '会话轮次', 'invalid-evidence');
        insist(raw.ordinal === index + 1, 'invalid-evidence', '会话轮次不是连续编号。');
        const input = normalizeCase(raw.input);
        insist(same(input, raw.input), 'invalid-evidence', '工况编码不是规范形式。');
        const fingerprint = digest(experimentalInput(input));
        insist(fingerprint === raw.inputFingerprint, 'integrity-error', '工况指纹不符。');
        const capture = roundCapture(raw.capture);
        insist(capture.initial === (index === 0), 'invalid-evidence', '只有首轮可标记为初始状态。');
        if (priorAfter) {
            insist(same(priorAfter, capture.baseline), 'continuity-error',
                '相邻轮次的内存边界不连续。', { round: index + 1 });
        }
        entries.push({ ordinal: raw.ordinal, input, inputFingerprint: fingerprint, capture });
        priorAfter = capture.after;
        const report = interpret({ capture, module, input });
        if (report.status === 'trapped') {
            trappedRound ??= index + 1;
            if (value.policy !== 'continue' && index !== value.rounds.length - 1) {
                insist(false, 'invalid-evidence', '陷阱后仍记录了后续轮次。');
            }
        }
    }
    if (value.policy === 'continue') {
        insist(outcome.endedBy !== 'trap', 'invalid-evidence', '继续策略不应在陷阱处结束会话。');
        insist(outcome.endedBy !== 'interrupted' || value.rounds.length === outcome.requested,
            'invalid-evidence', '继续策略不应因中断提前截断。');
    }
    if (outcome.endedBy === 'trap') {
        insist(trappedRound === value.rounds.length, 'invalid-evidence', '结束于陷阱的会话末轮不是陷阱轮。');
        insist(outcome.trappedAt === trappedRound, 'invalid-evidence', '陷阱轮次与记录不符。');
    } else {
        insist(trappedRound === null || value.policy === 'continue',
            'invalid-evidence', '未结束于陷阱的会话含陷阱轮。');
        if (value.policy === 'end') {
            insist(outcome.trappedAt === trappedRound, 'invalid-evidence', '陷阱轮次与记录不符。');
        }
    }
    const recomputed = buildSession({
        artifact: origin.artifact, module, binary, runtime,
        policy: value.policy, rounds: entries, outcome,
    });
    insist(same(recomputed.summary, value.summary), 'derivation-error', '会话摘要与逐轮记录不一致。');
    insist(recomputed.id === id, 'integrity-error', '会话标识无法复算。');
    return { bundle: recomputed, module, binary, kind: 'session' };
}

export function verifyAny(value) {
    if (value !== null && typeof value === 'object' && value.kind === 'session') return verifySession(value);
    return verifyBundle(value);
}

export function summarize(bundle) {
    const { id, runtime, origin, input, inputFingerprint, report } = bundle;
    return {
        id,
        artifact: origin.artifact,
        sha256: origin.sha256,
        runtime,
        scenario: input.name,
        inputFingerprint,
        status: report.status,
        terminal: report.terminal,
        order: report.observations.map((point) => point.mark),
        issues: report.issues,
        qualified: report.qualified,
        issued: report.issued,
        provenance: report.provenance,
        priorDraft: report.priorDraft,
        priorPublication: report.priorPublication,
        published: report.published,
        afterPublication: report.afterPublication,
    };
}

function terminalSummary(terminal) {
    return terminal.kind === 'returned'
        ? { kind: 'returned', value: terminal.value }
        : { kind: terminal.kind, reason: terminal.reason };
}

export function moduleOf(bundle) {
    const binary = base64Bytes(bundle.origin.wasm, maxBinary, '原始构件字节');
    const module = inspectWasm(binary);
    insist(module.sha256 === bundle.origin.sha256, 'integrity-error', '构件指纹与原始字节不符。');
    return module;
}

export function summarizeSession(bundle) {
    const module = moduleOf(bundle);
    return {
        id: bundle.id,
        artifact: bundle.origin.artifact,
        sha256: bundle.origin.sha256,
        runtime: bundle.runtime,
        policy: bundle.policy,
        outcome: bundle.outcome,
        rounds: bundle.summary.verdicts.length,
        issued: bundle.summary.issued,
        refused: bundle.summary.refused,
        stale: bundle.summary.stale,
        unsafe: bundle.summary.unsafe,
        verdicts: bundle.rounds.map((entry) => {
            const report = deriveRound(bundle, module, entry.ordinal);
            return {
                ordinal: entry.ordinal,
                scenario: entry.input.name,
                status: report.status,
                terminal: terminalSummary(report.terminal),
                provenance: report.provenance,
                issued: report.issued,
                priorDraft: report.priorDraft,
                priorPublication: report.priorPublication,
                published: report.published,
                afterPublication: report.afterPublication,
                issues: report.issues.map(({ code }) => code),
            };
        }),
    };
}

export function summarizeRound(bundle, ordinal) {
    const entry = bundle.rounds[ordinal - 1];
    insist(entry, 'not-found', '会话中找不到该轮次。', { round: ordinal });
    const { input } = entry;
    const report = deriveRound(bundle, moduleOf(bundle), ordinal);
    return {
        id: bundle.id,
        round: ordinal,
        artifact: bundle.origin.artifact,
        sha256: bundle.origin.sha256,
        runtime: bundle.runtime,
        scenario: input.name,
        input,
        inputFingerprint: entry.inputFingerprint,
        status: report.status,
        terminal: report.terminal,
        order: report.observations.map((point) => point.mark),
        issues: report.issues,
        qualified: report.qualified,
        issued: report.issued,
        provenance: report.provenance,
        priorDraft: report.priorDraft,
        priorPublication: report.priorPublication,
        draft: report.draft,
        published: report.published,
        afterPublication: report.afterPublication,
        changes: report.changes,
        observations: report.observations,
    };
}

export function roundCount(bundle) {
    return bundle.rounds.length;
}

export function checkStatus(value) {
    return statuses.includes(value);
}

export function provenanceKinds() {
    return { draft: draftProvenance, publication: publicationProvenance };
}
