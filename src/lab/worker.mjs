
import { parentPort, workerData } from 'node:worker_threads';
import { memory, marks, maxMarks, insist, EvidenceError } from '../protocol.mjs';
import { wasmFrames } from '../binary/wasm.mjs';

function recordMemory(access) {
    const result = {};
    for (const [name, { address, bytes }] of Object.entries(memory)) {
        result[name] = Buffer.from(new Uint8Array(access.buffer, address, bytes)).toString('hex');
    }
    return result;
}

function initialize(access, input) {
    const { address, bytes } = memory.input;
    const target = new Uint8Array(access.buffer, address, bytes);
    target.fill(0);
    target.set(input.pixels);
}

function recognizeTrap(error) {
    const candidates = [
        ['unreachable', /unreachable/u],
        ['memory-out-of-bounds', /memory access out of bounds/u],
        ['integer-divide-by-zero', /divide by zero/u],
        ['integer-overflow', /unrepresentable|integer overflow/u],
        ['stack-exhausted', /maximum call stack/u],
    ];
    const message = error.message.toLowerCase();
    return candidates.find(([, pattern]) => pattern.test(message))?.[0] ?? 'other-wasm-trap';
}

async function capture(data) {
    const { binary, onTrap = 'end' } = data;
    const rounds = data.rounds ?? [data.input];
    let sink = null;
    const observer = (tag, address, length) => {
        insist(sink !== null, 'observer-contract', '组件发出了无主的阶段观察。');
        sink(tag, address, length);
    };
    const { instance } = await WebAssembly.instantiate(binary, { lab: { observe: observer } });
    const captures = [];
    let endedBy = 'completed';
    let trappedAt = null;
    for (const [index, input] of rounds.entries()) {
        const events = [];
        sink = (tag, address, length) => {
            insist(events.length < maxMarks, 'trace-budget', '采集超过台架阶段预算。');
            const point = marks[tag];
            insist(point, 'observer-contract', '组件发出未知阶段。');
            const zone = memory[point.region];
            const expectedBytes = point.region === 'input' ? input.pixels.length : zone.bytes;
            insist(address === zone.address && length === expectedBytes, 'observer-contract',
                '阶段读取的区域与台架协议不一致。', { tag, address, length });
            const bytes = Buffer.from(new Uint8Array(instance.exports.memory.buffer, address, length));
            events.push({
                ordinal: events.length + 1,
                tag,
                address,
                bytes: bytes.toString('hex'),
                frames: wasmFrames(new Error().stack),
            });
        };
        // The instance and its linear memory are reused across rounds. Only the
        // input zone is re-initialised; draft and publication bytes are left as
        // the previous action left them, so residue is observable.
        const baseline = recordMemory(instance.exports.memory);
        initialize(instance.exports.memory, input);
        const before = recordMemory(instance.exports.memory);
        let terminal;
        try {
            const value = instance.exports.run(input.pixels.length, input.limit, input.slot);
            terminal = { kind: 'returned', value };
        } catch (error) {
            if (error instanceof WebAssembly.RuntimeError || error instanceof RangeError) {
                terminal = { kind: 'trap', reason: recognizeTrap(error), frames: wasmFrames(error.stack) };
            } else if (error instanceof EvidenceError) {
                terminal = { kind: 'interrupted', reason: error.code, frames: wasmFrames(error.stack) };
            } else {
                throw error;
            }
        }
        sink = null;
        captures.push({
            initial: index === 0,
            baseline,
            before,
            events,
            terminal,
            after: recordMemory(instance.exports.memory),
        });
        if (terminal.kind === 'trap') {
            trappedAt = index + 1;
            if (onTrap !== 'continue') {
                endedBy = 'trap';
                break;
            }
        } else if (terminal.kind === 'interrupted') {
            endedBy = 'interrupted';
            break;
        }
    }
    return {
        captures,
        outcome: { endedBy, trappedAt, ran: captures.length, requested: rounds.length },
    };
}

try {
    const payload = await capture(workerData);
    parentPort.postMessage({ payload });
} catch (error) {
    parentPort.postMessage({ error: { code: 'runtime-failure', message: error.message } });
}
