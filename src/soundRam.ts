import type { Interrupts } from "./timers.js";

// All internal addresses count 16-bit words. The three address registers
// count groups of four words. DMA4 transfers two words per bus grant.
const mask = 0x3ffff;
const transferClocks = 16; // Provisional internal FIFO service time per halfword.

export class SoundRam {
    private readonly words = new Int16Array(mask + 1);
    private readonly fifo = new Uint16Array(32);
    private head = 0;
    private count = 0;
    private cursor = 0;
    private mode = 0;
    private enabled = false;
    private pending = false;
    address = 0;
    next = Infinity;

    constructor(private readonly irq?: Pick<Interrupts, "request">) {}

    private touch(index: number) {
        if (this.enabled && !this.pending && (index >>> 2) === this.address) {
            this.pending = true;
            this.irq?.request(9);
        }
    }

    read(index: number) {
        this.touch(index & mask);
        return this.words[index & mask];
    }

    write(index: number, value: number) {
        this.touch(index & mask);
        this.words[index & mask] = value;
    }

    seek(address: number) { this.cursor = address * 4; }

    control(value: number, now: number) {
        this.enabled = (value & 0x8040) === 0x8040;
        if (!this.enabled) this.pending = false;
        const mode = (value >>> 4) & 3;
        if (mode === this.mode) return;
        // Discard prefetched reads on stop. Complete accepted writes before
        // software can redirect the transfer address or reverse direction.
        if (this.mode === 3) this.count = 0;
        else if (this.mode && (mode === 0 || mode === 3)) {
            while (this.count) this.drain();
        }
        this.mode = mode;
        this.next = Infinity;
        this.schedule(now);
    }

    ready(fromRam: boolean) {
        return fromRam ? this.mode === 2 && this.count === 0 : this.mode === 3 && this.count === 32;
    }

    get status() {
        return (this.pending ? 64 : 0) | (this.ready(true) ? 0x180 : this.ready(false) ? 0x280 : 0) |
            (this.next === Infinity ? 0 : 0x400);
    }

    private schedule(now: number) {
        const work = this.mode === 3 ? this.count < 32 : this.mode && this.count;
        this.next = work ? now + transferClocks : Infinity;
    }

    private push(value: number) {
        this.fifo[(this.head + this.count) & 31] = value;
        this.count++;
    }

    private pop() {
        const value = this.fifo[this.head];
        this.head = (this.head + 1) & 31;
        this.count--;
        return value;
    }

    enqueue(value: number, now: number) {
        if (this.count === 32 || this.mode === 3) return;
        this.push(value);
        if (this.next === Infinity) this.schedule(now);
    }

    dmaRead(now: number) {
        if (this.mode !== 3 || this.count < 2) throw new Error("DMA4 read without two SPU halfwords");
        const word = this.pop() | (this.pop() << 16);
        if (this.next === Infinity) this.schedule(now);
        return word >>> 0;
    }

    dmaWrite(word: number, now: number) {
        if (this.mode !== 2 || this.count > 30) throw new Error("DMA4 write without two free SPU halfwords");
        this.enqueue(word, now);
        this.enqueue(word >>> 16, now);
    }

    private drain() {
        this.write(this.cursor, this.pop());
        this.cursor = (this.cursor + 1) & mask;
    }

    advance(now: number) {
        if (this.mode === 3) {
            this.push(this.read(this.cursor));
            this.cursor = (this.cursor + 1) & mask;
        } else this.drain();
        this.schedule(now);
    }
}
