
import { Worker } from 'node:worker_threads';
import { inspectWasm } from '../binary/wasm.mjs';
import { fixtureBytes, flavorsAvailable } from '../../fixtures/bench.mjs';
import { normalizeCase } from './case.mjs';
import { EvidenceError, insist, integer, maxRounds, trapPolicies } from '../protocol.mjs';
import { buildBundle, buildSession } from '../evidence/bundle.mjs';

export function catalog() {
    return flavorsAvailable.map((name) => {
        const bytes = fixtureBytes(name);
        return { name, ...inspectWasm(bytes) };
    });
}

export function localArtifact(name) {
    insist(typeof name === 'string' && flavorsAvailable.includes(name), 'unknown-artifact',
        '只接受台架自带的本地构件。', { names: flavorsAvailable });
    return fixtureBytes(name);
}

function currentRuntime() {
    return {
        node: process.versions.node,
        v8: process.versions.v8,
        architecture: process.arch,
    };
}

function captureRuntime(binary, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
        let finished = false;
        const worker = new Worker(new URL('./worker.mjs', import.meta.url), {
            workerData: { binary, ...payload },
            resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
        });
        const finish = (error, result) => {
            if (finished) return;
            finished = true;
            clearTimeout(deadline);
            worker.terminate().catch(() => {});
            if (error) reject(error);
            else resolve(result);
        };
        const deadline = setTimeout(() => {
            finish(new EvidenceError('execution-timeout', '台架组件超过单轮时间预算。', { timeoutMs }));
        }, timeoutMs);
        worker.once('message', (message) => {
            if (message.error) finish(new EvidenceError(message.error.code, message.error.message));
            else finish(null, message.payload);
        });
        worker.once('error', (error) => finish(new EvidenceError('runtime-failure', error.message)));
        worker.once('exit', (exitCode) =>
            finish(new EvidenceError('runtime-failure', '采集端提前退出。', { exitCode })));
    });
}

export async function execute({ artifact, scenario, timeoutMs = 1200 }) {
    integer(timeoutMs, 100, 5000, '单轮时间预算');
    const input = normalizeCase(scenario);
    const bytes = localArtifact(artifact);
    const module = inspectWasm(bytes);
    const runtime = currentRuntime();
    const payload = await captureRuntime(bytes, { rounds: [input] }, timeoutMs);
    const [capture] = payload.captures;
    insist(capture, 'runtime-failure', '采集端没有返回该轮记录。');
    return buildBundle({ artifact, module, binary: bytes, input, runtime, capture });
}

export async function executeSession({ artifact, scenarios, timeoutMs = 1200, onTrap = 'end' }) {
    integer(timeoutMs, 100, 5000, '单轮时间预算');
    insist(trapPolicies.includes(onTrap), 'invalid-input', '陷阱处置只能是 end 或 continue。');
    insist(Array.isArray(scenarios) && scenarios.length >= 1 && scenarios.length <= maxRounds,
        'invalid-input', '一次会话需要 1 至 ' + maxRounds + ' 个图块。');
    const inputs = scenarios.map((scenario) => normalizeCase(scenario));
    const bytes = localArtifact(artifact);
    const module = inspectWasm(bytes);
    const runtime = currentRuntime();
    const payload = await captureRuntime(bytes, { rounds: inputs, onTrap }, timeoutMs);
    const rounds = payload.captures.map((capture, index) => ({ input: inputs[index], capture }));
    insist(rounds.length === payload.outcome.ran, 'runtime-failure', '会话轮次记录不一致。');
    return buildSession({
        artifact, module, binary: bytes, runtime,
        policy: onTrap, rounds, outcome: payload.outcome,
    });
}