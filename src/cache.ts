import type { Bus, Width } from "./bus.js";

// Physical tag above bit 11, one validity bit per instruction in a 16-byte line.
export class InstructionCache {
    private readonly tags = new Uint32Array(256);
    private readonly words = new Uint32Array(1024);
    control = 0x188; // Harness starts with scratchpad enabled, I-cache disabled.

    reset() {
        this.tags.fill(0);
        this.words.fill(0);
        this.control = 0x188;
    }

    get enabled() { return !!(this.control & 0x800); }

    cacheable(pc: number, user: boolean) {
        return this.enabled && !(pc & 3) &&
            (pc < 0x20000000 || (!user && pc >= 0x80000000 && pc < 0xa0000000));
    }

    lookup(pc: number) {
        const tag = this.tags[(pc >>> 4) & 255];
        if ((tag >>> 12) === ((pc & 0x1fffffff) >>> 12) && (tag & (1 << ((pc >>> 2) & 3)))) {
            return this.words[(pc >>> 2) & 1023];
        }
        return undefined;
    }

    // A tag hit with a missing word refills the whole line. A cold miss
    // streams forward from the requested word without wrapping.
    first(pc: number) {
        const tag = this.tags[(pc >>> 4) & 255];
        return (tag & 15) && (tag >>> 12) === ((pc & 0x1fffffff) >>> 12) ? (pc & ~15) >>> 0 : pc;
    }

    last(pc: number, first: number) {
        return first === pc && !(pc & 12) && !(this.control & 0x300) ? pc + 4 : (pc | 12) >>> 0;
    }

    fill(address: number, value: number) {
        const line = (address >>> 4) & 255, tag = address & 0x1ffff000;
        const valid = (this.tags[line] & 0x1ffff000) === tag ? this.tags[line] & 15 : 0;
        this.tags[line] = tag | valid | (1 << ((address >>> 2) & 3));
        this.words[(address >>> 2) & 1023] = value;
    }

    // Isolated diagnostic accesses bypass normal RAM, including tag-only
    // invalidation, which preserves the instruction SRAM.
    read(address: number, width: Width) {
        const word = this.words[(address >>> 2) & 1023];
        const tag = this.tags[(address >>> 4) & 255];
        const match = (tag >>> 12) === ((address & 0x1fffffff) >>> 12);
        const data = this.control & 4 ? (word & ~31) | (tag & 15) | (match ? 16 : 0) : word;
        return ((data >>> ((address & 3) * 8)) & (0xffffffff >>> (32 - width * 8))) >>> 0;
    }

    write(address: number, _width: Width, value: number) {
        if (this.control & 4) this.tags[(address >>> 4) & 255] = (address & 0x1ffff000) | (value & 15);
        else this.words[(address >>> 2) & 1023] = value;
    }
}

// Each store occupies an entire FIFO entry, even a byte or a masked SWL/SWR.
export class WriteBuffer {
    private readonly entries = Array.from({ length: 4 }, () => ({
        address: 0, width: 4 as Width, value: 0, mask: 0
    }));
    private head = 0;
    private page = -1;
    private streak = 0;
    count = 0;

    get address() { return this.entries[this.head].address; }

    // Only consecutive full words on the same 1 KiB page get the short
    // drain time. Idle cycles, other owners and partial stores end the run.
    grant(continuous: boolean) {
        const entry = this.entries[this.head];
        const page = (entry.address & 0x1fffff) >>> 10;
        if (!continuous || this.page !== page) this.streak = 0;
        this.page = page;
        this.streak = entry.width === 4 && entry.mask === 0xffffffff ? this.streak + 1 : 0;
        return this.streak > 2 ? 2 : 4;
    }

    write(address: number, width: Width, value: number, _user: boolean, mask = 0xffffffff) {
        const entry = this.entries[(this.head + this.count) & 3];
        entry.address = address;
        entry.width = width;
        entry.value = value;
        entry.mask = mask;
        this.count++;
    }

    drain(bus: Bus) {
        const { address, width, value, mask } = this.entries[this.head];
        bus.write(address, width, value, false, mask);
        this.head = (this.head + 1) & 3;
        this.count--;
    }
}
