import { hex, romSize } from "./bus.js";
import { CpuStop } from "./cpu.js";
import type { DiscImage } from "./disc.js";
import { Machine } from "./machine.js";

const view = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);
const ascii = (data: Uint8Array) => String.fromCharCode(...data);
const headerSize = 2048, ramSize = 0x200000;

function ram(address: number, size: number, name: string) {
    const base = address & 0x1fffffff;
    if (address < 0 || address > 0xffffffff || (address & 3) ||
        ![0, 4, 5].includes(address >>> 29) || base + size > ramSize) {
        throw new Error("Invalid " + name + " in PS-X EXE. Expected aligned main RAM.");
    }
    return base;
}

// Always construct a candidate machine. A bad replacement must leave the
// running machine's RAM, registers, drive and pending host reads untouched.
export function directEntry(exe: Uint8Array, disc?: DiscImage, defaultStack = 0x801ffff0) {
    if (exe.length < headerSize || ascii(exe.subarray(0, 8)) !== "PS-X EXE") {
        throw new Error("Expected a PS-X EXE header.");
    }
    const header = view(exe);
    const u32 = (n: number) => header.getUint32(n, true);
    const pc = u32(16), address = u32(24), length = u32(28);
    if (!length || length % headerSize || length > ramSize || exe.length !== headerSize + length) {
        throw new Error("Invalid PS-X EXE payload length.");
    }
    const base = ram(address, length, "destination"), entry = ram(pc, 4, "entry point");
    if (entry < base || entry >= base + length) throw new Error("Entry point is outside the loaded executable.");
    const clear = u32(44);
    if (clear) {
        const bss = ram(u32(40), clear, "BSS");
        if (bss < base + length && bss + clear > base) throw new Error("BSS overlaps the loaded executable.");
    }
    const stack = u32(48) ? u32(48) + header.getInt32(52, true) : defaultStack;
    ram(stack, 0, "stack");
    const m = new Machine(new Uint8Array(romSize));
    // Fresh RAM includes zero-filled BSS. No kernel or BIOS calls are emulated.
    for (let i = 0; i < length; i += 4) m.bus.write(base + i, 4, u32(headerSize + i));
    m.bus.write(0xfffe0130, 4, 0x988);
    m.cpu.pc = pc;
    m.cpu.nextPC = pc + 4;
    m.cpu.gpr[4] = 1;
    m.cpu.gpr[28] = u32(20);
    m.cpu.gpr[29] = m.cpu.gpr[30] = stack;
    if (disc) m.cd.mount(disc, 0);
    return m;
}

export function checkFirmware(rom: Uint8Array) {
    if (rom.length !== romSize || rom.every(b => b === rom[0]) || ascii(rom.subarray(0, 8)) === "PS-X EXE") {
        throw new Error("Choose a 512 KiB raw PlayStation BIOS dump.");
    }
}

export function firmwareReset(rom: Uint8Array, disc?: DiscImage) {
    checkFirmware(rom);
    const m = new Machine(rom);
    if (disc) m.cd.mount(disc, 0);
    return m;
}

interface RecordEntry {
    name: string;
    block: number;
    length: number;
    directory: boolean;
}

function record(bytes: Uint8Array, at: number): RecordEntry {
    const end = at + bytes[at];
    if (bytes[at] < 34 || end > bytes.length || at % 2048 + bytes[at] > 2048 ||
        at + 33 + bytes[at + 32] > end || !bytes[at + 32]) throw new Error("Invalid ISO directory record.");
    const data = view(bytes);
    const both = (offset: number) => {
        const value = data.getUint32(at + offset, true);
        if (data.getUint32(at + offset + 4) !== value) throw new Error("Mismatched ISO extent fields.");
        return value;
    };
    if (bytes[at + 25] & 128 || bytes[at + 26] || bytes[at + 27]) {
        throw new Error("Interleaved or multi-extent ISO files are unsupported.");
    }
    const name = ascii(bytes.subarray(at + 33, at + 33 + bytes[at + 32])).toUpperCase();
    return { name, block: both(2) + bytes[at + 1], length: both(10), directory: !!(bytes[at + 25] & 2) };
}

async function directory(disc: DiscImage, dir: RecordEntry) {
    if (!dir.directory || !dir.length || dir.length > 0x40000) throw new Error("Invalid ISO directory size.");
    const bytes = await disc.extent(dir.block, dir.length);
    const entries = new Map<string, RecordEntry>();
    for (let at = 0; at < bytes.length;) {
        if (!bytes[at]) {
            at += 2048 - at % 2048;
            continue;
        }
        const entry = record(bytes, at);
        const key = entry.name.replace(/;1$/, "");
        if (entries.has(key)) throw new Error("Ambiguous ISO filename.");
        entries.set(key, entry);
        at += bytes[at];
    }
    return entries;
}

// Explicit diagnostic fast boot. Resolve names inside the mounted image
// only, never as paths on the user's filesystem.
export async function discEntry(disc: DiscImage) {
    const pvd = await disc.extent(16, 2048);
    if (view(pvd).getUint16(128, true) !== 2048 || view(pvd).getUint16(130) !== 2048) {
        throw new Error("Expected 2048-byte ISO logical blocks.");
    }
    let entries = await directory(disc, record(pvd, 156));
    const config = entries.get("SYSTEM.CNF");
    let path = "PSX.EXE", stack: number | undefined;
    if (config) {
        if (config.directory || config.length > 8192) throw new Error("Invalid SYSTEM.CNF.");
        const text = ascii(await disc.extent(config.block, config.length)).split("\0", 1)[0];
        const boot = /^\s*BOOT\s*=\s*cdrom:\s*([^\r\n]+)/im.exec(text);
        if (!boot) throw new Error("Missing CD boot path in SYSTEM.CNF.");
        path = boot[1].trim().toUpperCase().replace(/^[/\\]+|;1$/g, "");
        const sp = /^\s*STACK\s*=\s*(?:0x)?([a-f0-9]{1,8})\s*$/im.exec(text);
        if (sp && parseInt(sp[1], 16)) stack = parseInt(sp[1], 16);
    }
    const parts = path.split(/[/\\]/);
    if (parts.length > 8 || parts.some(p => !p || p === "." || p === "..")) throw new Error("Invalid CD boot path.");
    for (const [index, name] of parts.entries()) {
        const entry = entries.get(name);
        if (!entry) throw new Error("Missing ISO boot entry " + name);
        if (index === parts.length - 1) {
            if (entry.directory) throw new Error("CD boot path is a directory.");
            return { path, machine: directEntry(await disc.extent(entry.block, entry.length), disc, stack) };
        }
        entries = await directory(disc, entry);
    }
    throw new Error("Missing boot executable.");
}

export type BootPath = "direct" | "firmware";

interface RunOptions {
    cancelled?: () => boolean;
    yieldHost?: () => Promise<void>;
    batchPolls?: boolean;
}

export async function runBoot(m: Machine, path: BootPath, clocks: number,
    { cancelled, yieldHost, batchPolls = false }: RunOptions = {}) {
    if (!Number.isSafeInteger(m.tick + clocks) || clocks < 0) throw new RangeError("Invalid boot clock budget.");
    const start = m.cpu.pc, end = m.tick + clocks;
    let reason: string | undefined;
    const observer = m.beforeInstruction;
    if (path === "direct") m.beforeInstruction = cpu => {
        observer?.(cpu);
        const address = cpu.pc & 0x1fffffff;
        if (address === 0xa0 || address === 0xb0 || address === 0xc0) {
            throw new CpuStop(cpu.tick, cpu.pc, undefined, "Missing BIOS service " + hex(cpu.gpr[9]) +
                " from RA " + hex(cpu.gpr[31]));
        }
        if (address >= 0x1fc00000 || cpu.fault) {
            throw new CpuStop(cpu.tick, cpu.pc, undefined, cpu.fault ?
                "Exception " + cpu.fault.code + " from " + hex(cpu.fault.pc) : "Entered unmapped firmware");
        }
    };
    try {
        while (m.tick < end && !cancelled?.()) {
            await m.run(Math.min(600000, end - m.tick), batchPolls && !observer);
            if (yieldHost && m.tick < end && !cancelled?.()) await yieldHost();
        }
    } catch (error) {
        if (!(error instanceof CpuStop)) throw error;
        reason = error.message;
    } finally {
        m.beforeInstruction = observer;
    }
    return { path, start: hex(start), pc: hex(m.cpu.pc), clocks: m.tick, steps: m.cpu.tick,
        fields: m.gpu.scan.fields, post: m.post, reason };
}
