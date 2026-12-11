
import { Buffer } from 'node:buffer';
import { insist, memory, integer, maxRounds } from '../protocol.mjs';
import { summarize, summarizeSession, summarizeRound, deriveRound } from './bundle.mjs';
import { instructionWindow } from '../binary/instructions.mjs';

function parseNumber(value, name, min, max) {
    insist(typeof value === 'string' && /^(?:0|[1-9]\d{0,9})$/u.test(value), 'usage',
        name + ' 须为十进制整数。');
    return integer(Number(value), min, max, name, 'usage');
}

export function actualOptions(values) {
    const options = {};
    if (values['timeout-ms'] !== undefined) {
        options.timeoutMs = parseNumber(values['timeout-ms'], '超时', 100, 5000);
    }
    if (values.radius !== undefined) options.radius = parseNumber(values.radius, '扫描半径', 1, 4);
    if (values.limit !== undefined) options.limit = parseNumber(values.limit, '每页条数', 1, 50);
    if (values.after !== undefined) options.after = values.after;
    if (values['on-trap'] !== undefined) options.onTrap = values['on-trap'];
    return options;
}

function roundNumber(value) {
    return parseNumber(value, '轮次序号', 1, maxRounds);
}

function stageDetails({ bundle, module, report }, stringIndex) {
    const choice = parseNumber(stringIndex, '阶段序号', 1, 16);
    const event = report.observations.find((item) => item.ordinal === choice);
    insist(event, 'not-found', '找不到相应阶段。', { choice });
    const bytes = Buffer.from(bundle.origin.wasm, 'base64');
    const sites = event.frames.map((site) => {
        if (!site.verified) return { site, nearby: null };
        const range = module.functions.find((item) => item.index === site.functionIndex);
        const low = Math.max(range.instructionStart, site.offset - 4);
        const high = Math.min(range.end, site.offset + 5);
        return {
            site,
            nearby: { fileOffset: low, hex: bytes.subarray(low, high).toString('hex') },
            instructions: instructionWindow(range.instructions, site.offset),
        };
    });
    return { id: bundle.id, event, sites };
}

function functionDetails({ bundle, module, report }, stringIndex) {
    const index = parseNumber(stringIndex, '函数索引', 1, 64);
    const selected = module.functions.find((entry) => entry.index === index);
    insist(selected, 'not-found', '该程序没有相应的本地函数。', { index });
    const observations = report.observations
        .filter((point) => point.frames.some((site) => site.functionIndex === index && site.verified))
        .map(({ ordinal, mark }) => ({ ordinal, mark }));
    const terminal = report.terminal.frames?.filter((site) =>
        site.functionIndex === index && site.verified) ?? [];
    return { id: bundle.id, origin: bundle.origin.sha256, function: selected, observations, terminal };
}

function regionOf(context, region) {
    return {
        zone: region,
        address: memory[region].address,
        baseline: context.baseline[region],
        before: context.before[region],
        after: context.after[region],
        changes: context.report.changes[region],
        seenAt: context.report.observations.filter((entry) =>
            entry.region === region).map(({ ordinal, mark }) => ({ ordinal, mark })),
    };
}

function singleContext(source) {
    const { bundle, module } = source;
    return {
        bundle, module, report: bundle.report,
        baseline: bundle.capture.baseline,
        before: bundle.capture.before,
        after: bundle.capture.after,
    };
}

function roundContext(source, ordinal) {
    const { bundle, module } = source;
    const report = deriveRound(bundle, module, ordinal);
    const entry = bundle.rounds[ordinal - 1];
    return {
        bundle, module, report,
        baseline: entry.capture.baseline,
        before: entry.capture.before,
        after: entry.capture.after,
    };
}

function roundListing(source) {
    const { bundle, module } = source;
    return bundle.rounds.map((entry, index) => {
        const report = deriveRound(bundle, module, index + 1);
        return {
            ordinal: index + 1,
            scenario: entry.input.name,
            status: report.status,
            terminal: report.terminal.kind === 'returned'
                ? { kind: 'returned', value: report.terminal.value }
                : { kind: report.terminal.kind, reason: report.terminal.reason },
            provenance: report.provenance,
            issued: report.issued,
            priorDraft: report.priorDraft,
            priorPublication: report.priorPublication,
            published: report.published,
            afterPublication: report.afterPublication,
            issues: report.issues.map(({ code }) => code),
            order: report.observations.map((point) => point.mark),
        };
    });
}

function details(context, values) {
    const choices = [values.stage, values.function, values.region].filter((item) => item !== undefined);
    insist(choices.length <= 1, 'usage', '一次查询只能选择一个细查视图。');
    if (values.stage !== undefined) return stageDetails(context, values.stage);
    if (values.function !== undefined) return functionDetails(context, values.function);
    if (values.region !== undefined) {
        insist(Object.hasOwn(memory, values.region), 'usage', '未知的内存区域。',
            { regions: Object.keys(memory) });
        return { id: context.bundle.id, ...regionOf(context, values.region) };
    }
    return null;
}

export function selectors(source, values) {
    if (source.kind === 'session') {
        if (values.round !== undefined) {
            const ordinal = roundNumber(values.round);
            insist(ordinal <= source.bundle.rounds.length, 'not-found', '会话中找不到该轮次。', { round: ordinal });
            const context = roundContext(source, ordinal);
            const selected = details(context, values);
            if (selected) return { round: ordinal, ...selected };
            return { summary: summarizeRound(source.bundle, ordinal), report: context.report };
        }
        insist(values.stage === undefined && values.function === undefined && values.region === undefined,
            'usage', '会话证物须先用 --round 指定轮次。');
        return { summary: summarizeSession(source.bundle), rounds: roundListing(source) };
    }
    insist(values.round === undefined, 'usage', '单轮证物不接受 --round。');
    const context = singleContext(source);
    const selected = details(context, values);
    if (selected) return selected;
    return { summary: summarize(source.bundle), report: source.bundle.report, module: source.module };
}
