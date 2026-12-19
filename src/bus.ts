import { InstructionCache } from "./cache.js";

export const romSize = 512 * 1024;
export type Width = 1 | 2 | 4;
type Access = "fetch" | "read" | "write";

export function hex(value: number) {
    return "0x" + (value >>> 0).toString(16).padStart(8, "0");
}

// A real address/bus fault vectors through COP0. A peripheral that has not
// been implemented must stop the experiment instead of returning invented data.
export class BusFault extends Error {
    constructor(readonly kind: "address" | "bus" | "unsupported", readonly address: number,
        readonly access: Access, readonly width: Width, reason: string) {
        super(access + (width * 8) + " at " + hex(address) + " — " + reason);
    }
}

export interface Transfer {
    access: Access;
    address: number;
    width: Width;
    value: number;
    mask: number;
}

// Register handlers see aligned physical addresses and active lanes. Writes
// must never imply a read, since MODE and other registers have side effects.
export interface Registers {
    read(address: number, mask: number): number | undefined;
    write(address: number, value: number, mask: number): boolean;
}

function decode(address: number, access: Access, width: Width, user: boolean): number {
    if ((address & (width - 1)) !== 0 || (user && address >= 0x80000000)) {
        throw new BusFault("address", address, access, width, "Misaligned or privileged address");
    }
    // Only the lower 512 MiB of KUSEG and the two direct kernel segments alias.
    if (address < 0x20000000) return address;
    if (address >= 0x80000000 && address < 0xc0000000) return address & 0x1fffffff;
    if (address >= 0xfffe0000 && address < 0xfffe0200) return address;
    throw new BusFault("bus", address, access, width, "Unmapped segment");
}

export class Bus {
    readonly cache = new InstructionCache();
    readonly memoryControl = new Uint32Array(10);
    registers?: Registers;
    private readonly ram = new DataView(new ArrayBuffer(2 * 1024 * 1024));
    private readonly scratch = new DataView(new ArrayBuffer(1024));
    private readonly rom: DataView;

    copyRom() { return new Uint8Array(this.rom.buffer).slice(); }
    trace?: (transfer: Transfer) => void;

    constructor(image: Uint8Array) {
        if (image.length !== romSize) throw new RangeError("Expected a 512 KiB boot ROM.");
        this.rom = new DataView(new Uint8Array(image).buffer);
        // Start with the retail DEV0 mapping until firmware configures it.
        this.memoryControl[0] = 0x1f000000;
        this.memoryControl[2] = 0x0013243f;
    }

    private region(physical: number, address: number, access: Access, width: Width): DataView {
        if (physical < 0x00800000) return this.ram;
        if (physical >= 0x1fc00000 && physical < 0x1fc00000 + romSize) {
            if (access !== "write") return this.rom;
            throw new BusFault("unsupported", address, access, width, "Write to boot ROM");
        }
        if (physical >= 0x1f800000 && physical < 0x1f800400) {
            if (address < 0xa0000000 && access !== "fetch" && (this.cache.control & 0x80)) return this.scratch;
            throw new BusFault("bus", address, access, width, "Scratchpad is cached-segment data only");
        }
        if (physical >= 0xfffe0000 || (physical >= 0x1f000000 && physical < 0x1f800000) ||
            (physical >= 0x1f801000 && physical < 0x1fc00000)) {
            throw new BusFault("unsupported", address, access, width, "I/O or expansion device is not implemented");
        }
        throw new BusFault("bus", address, access, width, "Unmapped physical address");
    }

    // All three windows are naturally aligned powers of two. Masking happens
    // only after decoding so a bad address cannot silently wrap into RAM.
    fetch(address: number, user = false): number {
        address >>>= 0;
        if (!this.cache.cacheable(address, user)) return this.fetchWord(address, user);
        const word = this.cache.lookup(address);
        if (word !== undefined) return word;
        const start = this.cache.first(address), last = this.cache.last(address, start);
        for (let at = start; at <= last; at += 4) this.cache.fill(at, this.fetchWord(at, user));
        return this.cache.lookup(address)!;
    }

    fetchWord(address: number, user: boolean) {
        const region = this.region(decode(address, "fetch", 4, user), address, "fetch", 4);
        const value = region.getUint32(address & (region.byteLength - 1), true);
        this.trace?.({ access: "fetch", address, width: 4, value, mask: 0xffffffff });
        return value;
    }

    read(address: number, width: Width, user = false): number {
        address >>>= 0;
        const physical = decode(address, "read", width, user);
        const mask = 0xffffffff >>> (32 - width * 8);
        if (physical >= 0x1f000000 && physical < 0x1f800000) {
            // No parallel cartridge is attached. Only the selected DEV0
            // window floats high. The base ignores the low N address bits.
            const bits = (this.memoryControl[2] >>> 16) & 31;
            if (bits > 23) throw new BusFault("unsupported", address, "read", width, "Oversized DEV0 window");
            const size = 1 << bits;
            const offset = physical - (this.memoryControl[0] & -size);
            if (offset < 0 || offset + width > size) {
                throw new BusFault("bus", address, "read", width, "Outside DEV0 window");
            }
            this.trace?.({ access: "read", address, width, value: mask, mask });
            return mask;
        }
        if (physical >= 0x1f801000 && physical < 0x1f802000 || physical >= 0xfffe0000) {
            const word = (physical & ~3) >>> 0, shift = (physical & 3) * 8;
            const data = word === 0xfffe0130 ? this.cache.control : this.registers?.read(word, (mask << shift) >>> 0);
            if (data === undefined) throw new BusFault("unsupported", address, "read", width, "Unmapped register");
            const value = ((data >>> shift) & mask) >>> 0;
            this.trace?.({ access: "read", address, width, value, mask });
            return value;
        }
        const region = this.region(physical, address, "read", width);
        const offset = address & (region.byteLength - 1);
        const value = width === 4 ? region.getUint32(offset, true) :
            width === 2 ? region.getUint16(offset, true) : region.getUint8(offset);
        this.trace?.({ access: "read", address, width, value, mask });
        return value;
    }

    write(address: number, width: Width, value: number, user = false, mask = 0xffffffff) {
        address >>>= 0;
        const physical = decode(address, "write", width, user);
        if (physical >= 0x1f801000 && physical < 0x1f802000 || physical === 0x1f802041 || physical >= 0xfffe0000) {
            const word = (physical & ~3) >>> 0, shift = (physical & 3) * 8;
            // The SPU sees both low bytes of the source register on an
            // even-address SB. Odd-address byte strobes are ignored there.
            const soundByte = width === 1 && !(physical & 1) && physical >= 0x1f801c00 && physical < 0x1f801e80;
            mask = soundByte ? 0xffff : (mask & (0xffffffff >>> (32 - width * 8))) >>> 0;
            const lanes = (mask << shift) >>> 0, data = ((value & mask) << shift) >>> 0;
            if (word === 0xfffe0130) {
                this.cache.control = (((this.cache.control & ~lanes) | data) & ~0x440) >>> 0;
            } else if (!this.registers?.write(word, data, lanes)) {
                throw new BusFault("unsupported", address, "write", width, "Unmapped register");
            }
            this.trace?.({ access: "write", address, width, value: (value & mask) >>> 0, mask });
            return;
        }
        const region = this.region(physical, address, "write", width);
        const offset = address & (region.byteLength - 1);
        if (width === 4) {
            // SWL/SWR select byte lanes. Merge only within ordinary memory,
            // never via a second externally visible (potentially MMIO) read.
            const word = mask === 0xffffffff ? value : (region.getUint32(offset, true) & ~mask) | (value & mask);
            region.setUint32(offset, word, true);
        } else if (width === 2) {
            mask = 0xffff;
            region.setUint16(offset, value, true);
        } else {
            mask = 0xff;
            region.setUint8(offset, value);
        }
        this.trace?.({ access: "write", address, width, value: (value & mask) >>> 0, mask });
    }
}
