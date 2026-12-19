import type { DiscImage } from "./disc.js";
import { Machine } from "./machine.js";
import type { Field } from "./scanout.js";

const table = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let i = 0; i < 8; i++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
    return n;
});

export function crc32(bytes: Uint8Array) {
    let crc = -1;
    for (let i = 0; i < bytes.length; i++) crc = table[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
    return ~crc >>> 0;
}

// Use all track bytes and the resolved TOC, independent of local paths.
// Retain only the small manifest. Even a multi-file disc needs one read at a time.
export async function discIdentity(disc: DiscImage, cancelled?: () => boolean) {
    const files = [...new Set(disc.tracks.map(t => t.file))];
    const tracks = disc.tracks.map(({ file, ...track }) => [files.indexOf(file), track]);
    const sums: number[][] = [];
    for (const file of files) {
        const parts = [file.size];
        for (let at = 0; at < file.size; at += 2097152) {
            if (cancelled?.()) throw new Error("Stopped checking the previous disc.");
            const size = Math.min(2097152, file.size - at);
            const bytes = await file.read(at, size);
            if (bytes.length !== size) throw new Error("Incomplete disc read while identifying save slots.");
            parts.push(crc32(bytes));
        }
        sums.push(parts);
    }
    return JSON.stringify([tracks, sums]);
}

// IndexedDB structured-clone format. All independent storage is copied at
// capture. The directory binds each buffer's size and CRC to its position.
export interface Snapshot {
    version: number;
    directory: string;
    checksum: number;
    blocks: Uint8Array[];
}

function checksum(text: string) {
    const words = new Uint16Array(text.length);
    for (let i = 0; i < text.length; i++) words[i] = text.charCodeAt(i);
    return crc32(new Uint8Array(words.buffer));
}

function invalid(): never { throw new Error("Damaged or incompatible PS1 state."); }

// Walk the local class layout in a stable order. Never take property names,
// constructors or object references from storage. Fixed views stay wired to
// their original typed arrays (e.g. voice registers share the SPU register file).
function transfer(m: Machine, blocks: Uint8Array[], input?: unknown[]) {
    const values: unknown[] = [], layout: string[] = [];
    const objects = new Set<object>(), memory = new Set<ArrayBufferLike>();
    let index = 0, block = 0;
    function scalar(value: unknown) {
        if (input) {
            if (index >= input.length) invalid();
            return input[index++];
        }
        values.push(value);
        return value;
    }
    function bytes(value?: Uint8Array) {
        if (input) return blocks[block++] ?? invalid();
        blocks.push(value!.slice());
        return value!;
    }
    function visit(object: object, path: string) {
        if (objects.has(object)) return;
        objects.add(object);
        const record = object as Record<string, unknown>;
        for (const key of Object.keys(record).sort()) {
            const name = path ? path + "." + key : key;
            const value = record[key];
            // Host callbacks, media, DMA ports and the cleared scanout pool.
            if (key === "trace" || key === "port" || key === "beforeInstruction" ||
                ["bus.rom", "cd.image", "cd.request", "cd.audio", "spu.output", "gpu.scan.spare"].includes(name) ||
                typeof value === "function") continue;
            layout.push(name);
            if (name === "gpu.scan.current" || name === "gpu.scan.last") {
                const field = value as Field | undefined;
                const dims = scalar(field && [field.width, field.height, field.parity]);
                if (dims == null) continue;
                if (!Array.isArray(dims) || dims.length !== 3 || !dims.every(Number.isInteger)) invalid();
                const [width, height, parity] = dims;
                const pixels = bytes(field?.pixels);
                if (width < 0 || width > 1024 || height < 0 || height > 314 ||
                    width * height * 3 !== pixels.length || (parity & ~1)) invalid();
                if (input) record[key] = { width, height, parity, pixels: pixels.slice() };
            } else if (name === "cd.data" || name === "cd.buffered" || name === "cd.header" || key === "reply") {
                const length = scalar((value as Uint8Array | undefined)?.length);
                if (length == null && key !== "reply") continue;
                const data = bytes(value as Uint8Array);
                if (length !== data.length || data.length > (key === "reply" ? 9 : 2352)) invalid();
                if (input) record[key] = data.slice();
            } else if (key === "axes") {
                const axes = scalar(value);
                if (!Array.isArray(axes) || axes.length !== 4 || !axes.every(Number.isFinite)) invalid();
                if (input) record[key] = axes.slice();
            } else if (name === "cpu.fault") {
                const fault = scalar(value);
                if (input) record[key] = fault ?? undefined;
            } else if (ArrayBuffer.isView(value)) {
                if (memory.has(value.buffer)) continue;
                memory.add(value.buffer);
                const view = new Uint8Array(value.buffer);
                const data = bytes(view);
                if (data.length !== view.length) invalid();
                if (input) view.set(data);
            } else if (value && typeof value === "object") {
                visit(value, name);
            } else {
                const saved = scalar(value === Infinity ? "+inf" : value);
                if (!input) continue;
                const decoded = saved === "+inf" ? Infinity : saved ?? undefined;
                if (value === undefined ? decoded !== undefined && typeof decoded !== "number" :
                    typeof decoded !== typeof value) invalid();
                record[key] = decoded;
            }
        }
    }
    visit(m, "");
    if (input && (index !== input.length || block !== blocks.length)) invalid();
    return { values, schema: checksum(layout.join("|")) };
}

const cards = (m: Machine) => m.sio.cards.map(card => crc32(card.image)).join("/");
const manifest = (blocks: Uint8Array[]) => blocks.map(b => [b.length, crc32(b)]);

export function saveState(m: Machine, profile: string): Snapshot {
    const blocks: Uint8Array[] = [];
    const { values, schema } = transfer(m, blocks);
    const directory = JSON.stringify({ profile, rom: crc32(m.bus.copyRom()), cards: cards(m),
        schema, values, buffers: manifest(blocks) });
    return { version: 1, directory, checksum: checksum(directory), blocks };
}

export function loadState(current: Machine, profile: string, state: Snapshot) {
    if (state?.version !== 1) throw new Error("Unsupported PS1 state version.");
    const { directory, blocks } = state;
    if (typeof directory !== "string" || checksum(directory) !== state.checksum ||
        !Array.isArray(blocks) || !blocks.every(b => b instanceof Uint8Array)) invalid();
    const info = JSON.parse(directory);
    const rom = current.bus.copyRom();
    if (info.profile !== profile || info.rom !== crc32(rom)) {
        throw new Error("This state needs its original disc, program and firmware.");
    }
    if (info.cards !== cards(current)) throw new Error("Memory card contents changed. Newer saves are protected.");
    if (!Array.isArray(info.values) || JSON.stringify(info.buffers) !== JSON.stringify(manifest(blocks))) invalid();
    const next = new Machine(rom);
    next.sio.cards.forEach((card, i) => card.shareMedia(current.sio.cards[i]));
    if (transfer(next, blocks, info.values).schema !== info.schema) invalid();
    next.cd.resumeMedia(current.cd);
    return next;
}
