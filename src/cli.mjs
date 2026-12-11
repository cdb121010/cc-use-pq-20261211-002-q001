
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { EvidenceStore } from './archive/store.mjs';
import { actualOptions, selectors } from './evidence/query.mjs';
import { loadCase } from './lab/case.mjs';
import { execute, executeSession, catalog } from './lab/run.mjs';
import { sweep } from './lab/sweep.mjs';
import { summarize, summarizeSession } from './evidence/bundle.mjs';
import { compareSelected } from './evidence/compare.mjs';
import { replayBundle } from './evidence/replay.mjs';
import { EvidenceError, insist, integer, maxRounds, trapPolicies } from './protocol.mjs';

const usage = `标本成像台架物证
  node src/cli.mjs catalog
  node src/cli.mjs run --store DIR --artifact NAME --case FILE [--timeout-ms N] [--metrics]
  node src/cli.mjs session --store DIR --artifact NAME --case FILE [--case FILE ...] [--on-trap end|continue] [--timeout-ms N] [--metrics]
  node src/cli.mjs sweep --store DIR --artifact NAME --case FILE --radius N [--timeout-ms N]
  node src/cli.mjs verify --store DIR ID
  node src/cli.mjs inspect --store DIR ID [--round N] [--stage N | --function N | --region ZONE]
  node src/cli.mjs compare --store DIR LEFT RIGHT [--left-round N] [--right-round N]
  node src/cli.mjs replay --store DIR ID [--timeout-ms N]
  node src/cli.mjs list --store DIR [--after ID] [--limit N]

  --case 可重复，按给定顺序在同一实例内连续处理 1 至 16 个图块。`;

const commands = Object.freeze({
    catalog: { args: 0, options: [] },
    run: { args: 0, options: ['store', 'artifact', 'case', 'timeout-ms', 'metrics'], required: ['store', 'artifact', 'case'] },
    session: {
        args: 0,
        options: ['store', 'artifact', 'case', 'on-trap', 'timeout-ms', 'metrics'],
        required: ['store', 'artifact', 'case'],
        repeated: ['case'],
    },
    sweep: {
        args: 0,
        options: ['store', 'artifact', 'case', 'radius', 'timeout-ms'],
        required: ['store', 'artifact', 'case', 'radius'],
    },
    verify: { args: 1, options: ['store'], required: ['store'] },
    inspect: {
        args: 1,
        options: ['store', 'round', 'stage', 'function', 'region'],
        required: ['store'],
    },
    compare: {
        args: 2,
        options: ['store', 'left-round', 'right-round'],
        required: ['store'],
    },
    replay: { args: 1, options: ['store', 'timeout-ms'], required: ['store'] },
    list: { args: 0, options: ['store', 'after', 'limit'], required: ['store'] },
});

const booleans = new Set(['metrics']);

function isRepeated(command, key) {
    return command.repeated?.includes(key) === true;
}

function optionsFor(verb, rest) {
    insist(Object.hasOwn(commands, verb), 'usage', '未知命令。', { verb });
    const command = commands[verb];
    const options = Object.fromEntries(command.options.map((key) =>
        [key, { type: booleans.has(key) ? 'boolean' : 'string', multiple: isRepeated(command, key) }]));
    let parsed;
    try {
        parsed = parseArgs({ args: rest, options, allowPositionals: true, strict: true, tokens: true });
    } catch (error) {
        throw new EvidenceError('usage', error.message);
    }
    insist(parsed.positionals.length === command.args, 'usage', '指令所需的证物编号数量不符。');
    const seen = new Set();
    for (const token of parsed.tokens) {
        if (token.kind === 'option') {
            const repeated = isRepeated(command, token.name);
            if (!repeated) {
                insist(!seen.has(token.name), 'usage', '参数不能重复。', { name: token.name });
            }
            seen.add(token.name);
        }
    }
    for (const key of command.required ?? []) {
        const provided = parsed.values[key];
        const valid = isRepeated(command, key)
            ? Array.isArray(provided) && provided.length > 0 && provided.every((item) => typeof item === 'string' && item.length > 0)
            : typeof provided === 'string' && provided.length > 0;
        insist(valid, 'usage', '指令需要 --' + key + '。');
    }
    if (verb === 'session') {
        const cases = parsed.values.case;
        insist(Array.isArray(cases) && cases.length >= 1 && cases.length <= 16,
            'usage', '一次会话需要 1 至 16 个 --case。');
        const policy = parsed.values['on-trap'] ?? 'end';
        insist(trapPolicies.includes(policy), 'usage', '陷阱处置只能是 end 或 continue。');
    } else {
        insist(parsed.values['on-trap'] === undefined, 'usage', '该指令不接受 --on-trap。');
    }
    return parsed;
}

function elapsed(start) {
    return Math.ceil(performance.now() - start);
}

function sessionOptions(values) {
    return { ...actualOptions(values), onTrap: values['on-trap'] ?? 'end' };
}

async function handle(verb, values, args) {
    if (verb === 'catalog') return catalog();
    const store = new EvidenceStore(values.store);
    if (verb === 'session') {
        const cases = values.case;
        const scenarios = [];
        for (const path of cases) scenarios.push(await loadCase(path));
        const input = { artifact: values.artifact, scenarios, ...sessionOptions(values) };
        const start = performance.now();
        const bundle = await executeSession(input);
        const receipt = await store.put(bundle);
        const output = { reused: receipt.reused, ...summarizeSession(bundle) };
        if (values.metrics) {
            output.metrics = {
                elapsedMs: elapsed(start),
                processPeakKiB: process.resourceUsage().maxRSS,
                observationCount: bundle.rounds.reduce((total, entry) =>
                    total + entry.capture.events.length, 0),
                persistedBytes: Buffer.byteLength(JSON.stringify(receipt.bundle)),
            };
        }
        return output;
    }
    if (verb === 'sweep') {
        const scenario = await loadCase(values.case);
        return sweep({ artifact: values.artifact, scenario, store, ...actualOptions(values) });
    }
    if (verb === 'run') {
        const scenario = await loadCase(values.case);
        const input = { artifact: values.artifact, scenario, ...actualOptions(values) };
        const start = performance.now();
        const bundle = await execute(input);
        const receipt = await store.put(bundle);
        const output = { reused: receipt.reused, ...summarize(bundle) };
        if (values.metrics) {
            output.metrics = {
                elapsedMs: elapsed(start),
                processPeakKiB: process.resourceUsage().maxRSS,
                observationCount: bundle.capture.events.length,
                persistedBytes: Buffer.byteLength(JSON.stringify(receipt.bundle)),
            };
        }
        return output;
    }
    if (verb === 'list') return store.inventory(actualOptions(values));
    const source = await store.read(args[0]);
    if (verb === 'verify') {
        return source.kind === 'session'
            ? { verified: true, ...summarizeSession(source.bundle) }
            : { verified: true, ...summarize(source.bundle) };
    }
    if (verb === 'inspect') return selectors(source, values);
    if (verb === 'compare') {
        const other = await store.read(args[1]);
        const leftRound = values['left-round'] === undefined ? 1 : roundChoice(values['left-round'], '--left-round');
        const rightRound = values['right-round'] === undefined ? 1 : roundChoice(values['right-round'], '--right-round');
        return compareSelected(source, other, leftRound, rightRound);
    }
    return replayBundle(source.bundle, actualOptions(values));
}

function roundChoice(value, name) {
    insist(typeof value === 'string' && /^(?:0|[1-9]\d{0,9})$/u.test(value), 'usage',
        name + ' 须为十进制整数。');
    return integer(Number(value), 1, maxRounds, name + ' 轮次', 'usage');
}

async function main(argv) {
    const [verb, ...rest] = argv;
    if (verb === '--help' || verb === '-h') {
        process.stdout.write(usage + '\n');
        return;
    }
    const { values, positionals } = optionsFor(verb, rest);
    const result = await handle(verb, values, positionals);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

try {
    await main(process.argv.slice(2));
} catch (error) {
    const result = {
        error: error instanceof EvidenceError ? error.code : 'io-error',
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
    };
    process.stderr.write(JSON.stringify(result) + '\n');
    process.exitCode = error.code === 'usage' || error.code === 'invalid-input' ? 2 : 1;
}
