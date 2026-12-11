
import { describeFrame } from '../binary/wasm.mjs';
import { frameChain } from '../binary/instructions.mjs';
import {
    marks, memory, maxMarks, insist, integer, shape, isHex, outputWord, publishedMagic,
} from '../protocol.mjs';

const regionNames = Object.keys(memory);
const terminalKinds = new Set(['returned', 'trap', 'interrupted']);
const trapReasons = new Set([
    'unreachable', 'memory-out-of-bounds', 'integer-divide-by-zero',
    'integer-overflow', 'stack-exhausted', 'other-wasm-trap',
]);
const interruptions = new Set(['trace-budget', 'observer-contract']);
const order = Object.freeze({
    entered: [null],
    prepared: ['entered'],
    declined: ['prepared'],
    published: ['prepared'],
});

function checkedFrames(value, module) {
    insist(Array.isArray(value) && value.length <= 12, 'invalid-evidence', '运行帧向量无效。');
    return value.map((item) => {
        shape(item, ['functionIndex', 'offset'], [], 'Wasm 运行帧', 'invalid-evidence');
        const index = integer(item.functionIndex, 0, 100_000, '函数编号', 'invalid-evidence');
        const offset = integer(item.offset, 0, 2 ** 32 - 1, '文件偏移', 'invalid-evidence');
        return describeFrame(index, offset, module);
    });
}

function readSnapshot(snapshot, label) {
    shape(snapshot, regionNames, [], label, 'invalid-evidence');
    for (const zone of regionNames) {
        insist(isHex(snapshot[zone], memory[zone].bytes), 'invalid-evidence',
            label + ' 的区域字节无效。', { zone });
    }
    return snapshot;
}

function readTerminal(value, module) {
    insist(value !== null && typeof value === 'object' && terminalKinds.has(value.kind),
        'invalid-evidence', '未知结束类型。');
    if (value.kind === 'returned') {
        shape(value, ['kind', 'value'], [], '正常返回', 'invalid-evidence');
        return { kind: value.kind, value: integer(value.value, -(2 ** 31), 2 ** 31 - 1, '返回码', 'invalid-evidence') };
    }
    shape(value, ['kind', 'reason', 'frames'], [], '提前终止', 'invalid-evidence');
    const reasons = value.kind === 'trap' ? trapReasons : interruptions;
    insist(reasons.has(value.reason), 'invalid-evidence', '终止原因无效。');
    const frames = checkedFrames(value.frames, module);
    return { kind: value.kind, reason: value.reason, frames, attributionIssue: frameChain(frames, module) };
}

function readObservation(observation, index, module, input) {
    shape(observation, ['ordinal', 'tag', 'address', 'bytes', 'frames'], [], '阶段事件', 'invalid-evidence');
    insist(observation.ordinal === index + 1, 'invalid-evidence', '观测序列不是连续提交。');
    const descriptor = marks[observation.tag];
    insist(descriptor && Number.isInteger(observation.tag), 'invalid-evidence', '报告包含未知阶段。');
    const zone = memory[descriptor.region];
    const count = descriptor.region === 'input' ? input.pixels.length : zone.bytes;
    insist(observation.address === zone.address && isHex(observation.bytes, count),
        'invalid-evidence', '阶段读出的区域不一致。');
    const frames = checkedFrames(observation.frames, module);
    const attributionIssue = frameChain(frames, module, 0);
    return {
        ordinal: index + 1,
        mark: descriptor.name,
        region: descriptor.region,
        address: zone.address,
        bytes: observation.bytes,
        frames,
        locationVerified: attributionIssue === null, attributionIssue,
    };
}

function changedRanges(before, after) {
    const left = Buffer.from(before, 'hex');
    const right = Buffer.from(after, 'hex');
    const ranges = [];
    let start = -1;
    for (let index = 0; index <= left.length; index++) {
        const changed = index !== left.length && left[index] !== right[index];
        if (changed && start === -1) {
            start = index;
        } else if (!changed && start >= 0) {
            ranges.push({
                offset: start,
                before: left.subarray(start, index).toString('hex'),
                after: right.subarray(start, index).toString('hex'),
            });
            start = -1;
        }
    }
    return ranges;
}

function expectedWord(input, seal) {
    return {
        count: input.pixels.length,
        sum: input.pixels.reduce((sum, pixel) => sum + pixel, 0),
        slot: input.slot,
        seal,
    };
}

function matchWord(left, right) {
    return left.count === right.count && left.sum === right.sum && left.slot === right.slot
        && left.seal === right.seal;
}

function wordAt(snapshot, zone) {
    return outputWord(Buffer.from(snapshot[zone], 'hex'));
}

function emptyWord(word) {
    return word.count === 0 && word.sum === 0 && word.slot === 0 && word.seal === 0;
}

function sameWord(left, right) {
    return matchWord(left, right);
}

/*
 * A round is classified by what it actually did, not only by what it ended with.
 * The draft and the publication zone each get an independent provenance:
 *
 *   draft:       fresh    a verified preparation for this tile was witnessed
 *                residue  the bytes are an untouched leftover of an earlier action
 *                changed  the bytes moved without a verified preparation
 *                empty    the zone holds no word and was not touched
 *   publication: confirmed  a verified publication of this tile is in memory
 *                inherited  the bytes are an untouched leftover of an earlier action
 *                changed    the bytes moved without a verified publication
 *                empty      the zone holds no word and was not touched
 *
 * "fresh" and "confirmed" are deliberately reported even when the resulting
 * bytes are identical to the prior residue: the witnessed action, not the byte
 * difference, is what re-establishes the result for the current tile.
 */
function readProvenance(observations, input, before, after) {
    const draftBefore = wordAt(before, 'draft');
    const draftAfter = wordAt(after, 'draft');
    const publicationBefore = wordAt(before, 'published');
    const publicationAfter = wordAt(after, 'published');
    const wantedDraft = expectedWord(input, 0);
    const wantedPublication = expectedWord(input, publishedMagic);
    const prepared = observations.filter((event) => event.mark === 'prepared').at(-1);
    const published = observations.filter((event) => event.mark === 'published').at(-1);
    let draft;
    if (prepared?.locationVerified) {
        const witness = outputWord(Buffer.from(prepared.bytes, 'hex'));
        draft = matchWord(witness, wantedDraft) && matchWord(draftAfter, wantedDraft)
            ? 'fresh'
            : sameWord(draftAfter, draftBefore) && !emptyWord(draftBefore)
                ? 'residue' : emptyWord(draftAfter) ? 'empty' : 'changed';
    } else if (sameWord(draftAfter, draftBefore)) {
        draft = emptyWord(draftAfter) ? 'empty' : 'residue';
    } else {
        draft = 'changed';
    }
    let publication;
    if (published?.locationVerified && published.bytes === after.published
        && matchWord(publicationAfter, wantedPublication)) {
        publication = 'confirmed';
    } else if (sameWord(publicationAfter, publicationBefore)) {
        publication = emptyWord(publicationAfter) ? 'empty' : 'inherited';
    } else {
        publication = 'changed';
    }
    return { draft, publication };
}

function initializeJudgment(observations, input, capture, before, after, terminal) {
    const issues = [];
    const { baseline, initial } = capture;
    let previous = null;
    let prepared;
    let decision;
    const pixelBytes = Buffer.from(input.pixels).toString('hex');
    const expectedInput = Buffer.alloc(memory.input.bytes);
    expectedInput.set(input.pixels);
    if (before.input !== expectedInput.toString('hex')) issues.push({ code: 'initial-input-mismatch' });
    if (before.input !== after.input) issues.push({ code: 'input-mutated' });
    for (const zone of ['draft', 'published']) {
        if (before[zone] !== baseline[zone]) {
            issues.push({ code: 'continuity-mismatch', zone });
        }
        if (initial && baseline[zone] !== '00'.repeat(memory[zone].bytes)) {
            issues.push({ code: 'initial-result-not-empty', zone });
        }
    }
    if (terminal.kind !== 'returned' && terminal.attributionIssue) {
        issues.push({ code: 'unproven-terminal-site' });
    }
    for (const event of observations) {
        const { ordinal, mark, bytes } = event;
        if (!event.locationVerified) issues.push({ code: 'unproven-observation-site', ordinal });
        if (!order[mark].includes(previous)) issues.push({ code: 'unexpected-stage-order', ordinal });
        if (mark === 'entered' && bytes !== pixelBytes) {
            issues.push({ code: 'observed-input-mismatch', ordinal });
        }
        if (mark === 'prepared') {
            prepared = outputWord(Buffer.from(bytes, 'hex'));
            if (!matchWord(prepared, expectedWord(input, 0))) {
                issues.push({ code: 'draft-content-mismatch', ordinal });
            }
        }
        if (mark === 'declined' || mark === 'published') {
            decision = event;
            const word = outputWord(Buffer.from(bytes, 'hex'));
            const expected = expectedWord(input, mark === 'published' ? publishedMagic : 0);
            if (!matchWord(word, expected)) issues.push({ code: 'decision-content-mismatch', ordinal });
            if (prepared && !matchWord({ ...word, seal: 0 }, prepared)) {
                issues.push({ code: 'decision-differs-from-draft', ordinal });
            }
        }
        previous = mark;
    }
    return { issues, prepared, decision };
}

function classify(input, judgment, terminal, after, changes, provenance) {
    const { issues, decision, prepared } = judgment;
    const finalWord = outputWord(Buffer.from(after.published, 'hex'));
    const sum = expectedWord(input, 0).sum;
    const accepted = sum <= input.limit;
    const altered = changes.published.length > 0;
    if (altered && (terminal.kind !== 'returned' || terminal.value !== 1 || !accepted)) {
        issues.push({ code: 'uncommitted-publication' });
        return 'unsafe-publication';
    }
    if (terminal.kind === 'interrupted') {
        issues.push({ code: terminal.reason });
        return 'incomplete';
    }
    if (terminal.kind === 'trap') {
        return issues.length || provenance.draft !== 'fresh' ? 'incomplete' : 'trapped';
    }
    if (terminal.value !== 0 && terminal.value !== 1) {
        issues.push({ code: 'unknown-return-code' });
    }
    const intended = accepted ? 'published' : 'declined';
    if (terminal.value !== Number(accepted)) issues.push({ code: 'return-conflicts-with-input' });
    if (!prepared) issues.push({ code: 'missing-draft-evidence' });
    if (intended === 'published') {
        if (!decision) {
            if (provenance.publication === 'inherited') {
                issues.push({ code: 'publication-not-reconfirmed' });
                return 'stale-publication';
            }
            issues.push({ code: 'missing-or-contradictory-decision' });
        } else if (decision.mark !== intended) {
            issues.push({ code: 'missing-or-contradictory-decision' });
        }
        if (provenance.draft !== 'fresh') issues.push({ code: 'unproven-preparation' });
        if (decision?.bytes !== after.published || !matchWord(finalWord, expectedWord(input, publishedMagic))
            || provenance.publication !== 'confirmed') {
            issues.push({ code: 'published-state-mismatch' });
            if (decision && provenance.publication === 'inherited') {
                issues.push({ code: 'publication-not-reconfirmed' });
                return 'stale-publication';
            }
        }
    } else {
        if (decision?.mark !== intended) issues.push({ code: 'missing-or-contradictory-decision' });
        if (decision?.bytes !== after.draft) issues.push({ code: 'declined-draft-changed' });
        if (provenance.draft !== 'fresh') issues.push({ code: 'unproven-preparation' });
    }
    return issues.length ? 'incomplete' : intended;
}

export function interpret({ capture, module, input }) {
    shape(capture, ['initial', 'baseline', 'before', 'after', 'events', 'terminal'],
        [], '执行记录', 'invalid-evidence');
    insist(typeof capture.initial === 'boolean', 'invalid-evidence', '执行记录缺少初始状态标志。');
    const baseline = readSnapshot(capture.baseline, '进入前快照');
    const before = readSnapshot(capture.before, '运行前快照');
    const after = readSnapshot(capture.after, '运行后快照');
    insist(Array.isArray(capture.events) && capture.events.length <= maxMarks,
        'invalid-evidence', '运行阶段超出记录预算。');
    const observations = capture.events.map((event, index) => readObservation(event, index, module, input));
    const terminal = readTerminal(capture.terminal, module);
    const changes = Object.fromEntries(regionNames.map((zone) =>
        [zone, changedRanges(before[zone], after[zone])]));
    const provenance = readProvenance(observations, input, before, after);
    const judgment = initializeJudgment(observations, input, capture, before, after, terminal);
    const status = classify(input, judgment, terminal, after, changes, provenance);
    const publicWord = outputWord(Buffer.from(after.published, 'hex'));
    return {
        status,
        initial: capture.initial,
        terminal,
        observations,
        issues: judgment.issues,
        changes,
        provenance,
        priorDraft: wordAt(baseline, 'draft'),
        priorPublication: wordAt(baseline, 'published'),
        draft: judgment.prepared ?? null,
        published: status === 'published' ? publicWord : null,
        afterPublication: publicWord,
        qualified: status === 'published' || status === 'declined',
        issued: status === 'published',
    };
}
