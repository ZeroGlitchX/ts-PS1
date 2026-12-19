import type { Bus } from "./bus.js";
import type { Interrupts } from "./timers.js";

export interface DmaPort {
    // Set only if readiness is stable between device events and bus accesses.
    eventDriven?: boolean;
    ready?(fromRam: boolean): boolean;
    read?(): number;
    write?(value: number): void;
}

const start = 1 << 24, force = 1 << 28, terminator = 0xffffff;
const wordClocks = [1, 1, 1, 24, 4, 20, 1];

class Channel {
    base = 0;
    block = 0;
    control = 0;
    port?: DmaPort;
    cursor = 0;
    words = 0;
    next = 0;
    window = 0;
    resume = 0;
    header = false;
    running = false;

    get mode() { return (this.control >>> 9) & 3; }
    get fromRam() { return !!(this.control & 1); }

    ready(now: number) {
        if (!(this.control & start) || now < this.resume) return false;
        if (this.running && this.mode === 0) return true;
        if ((this.control & force) && !(this.mode === 0 && (this.control & (1 << 29)))) return true;
        return !!this.port && (this.port.ready?.(this.fromRam) ?? true);
    }

    begin() {
        if (!this.running) {
            this.cursor = this.base & 0xfffffc;
            this.words = (this.block & 0xffff) || 65536;
            this.header = this.mode === 2;
            this.running = true;
        }
        if (!(this.control & (1 << 29))) this.control &= ~force;
        this.window = 1 << ((this.control >>> 16) & 7);
    }
}

export class Dma {
    readonly channels = Array.from({ length: 7 }, () => new Channel());
    priority = 0x07654321;
    interrupt = 0;
    private active = 0;
    get idle() { return this.active === 0; }
    private locked = -1;
    private data = 0;
    private failed = false;

    constructor(private readonly bus: Bus, private readonly irq: Interrupts) {
        this.channels[6].control = 2;
    }

    read(address: number) {
        const n = (address >>> 4) & 7, offset = address & 15;
        if (n === 7) return offset === 0 ? this.priority : offset === 4 ? this.interrupt : undefined;
        const c = this.channels[n];
        return offset === 0 ? c.base : offset === 4 ? c.block : offset === 8 ? c.control : undefined;
    }

    write(address: number, data: number, lanes: number) {
        const old = this.read(address);
        if (old === undefined) return false;
        const value = ((old & ~lanes) | data) >>> 0;
        const n = (address >>> 4) & 7, offset = address & 15;
        if (n === 7) {
            if (offset === 0) this.priority = value;
            else this.setInterrupt((value & 0x00ff807f) | (old & ~data & 0x7f000000));
            return true;
        }
        const c = this.channels[n];
        if (offset === 0) c.base = value & 0xffffff;
        else if (offset === 4) c.block = value;
        else {
            c.control = n === 6 ? (value & 0x51000000) | 2 : value & 0x71770703;
            if (c.control & start) this.active |= 1 << n;
            else this.cancel(n);
        }
        return true;
    }

    private setInterrupt(bits: number) {
        const asserted = (bits & 0x8000) || ((bits & 0x800000) && (bits & 0x7f000000));
        if (asserted && !(this.interrupt >>> 31)) this.irq.request(3);
        this.interrupt = ((bits & 0x7fffffff) | (asserted ? 0x80000000 : 0)) >>> 0;
    }

    private signal(n: number, done: boolean) {
        const bit = 1 << n;
        if ((done || (this.interrupt & bit)) && (this.interrupt & 0x800000) && (this.interrupt & (bit << 16))) {
            this.setInterrupt(this.interrupt | (bit << 24));
        }
    }

    cancel(n: number) {
        const c = this.channels[n];
        c.running = false;
        c.resume = 0;
        c.control &= ~(start | force);
        this.active &= ~(1 << n);
        if (this.locked === n) this.locked = -1;
    }

    // After failed arbitration, a chopped transfer can wake up on its own.
    // Keep polling externally supplied ports unless they opt into batching.
    canWait(now: number) {
        if (this.idle) return true;
        for (const c of this.channels) {
            if (!(c.control & start)) continue;
            if (c.resume > now || (c.port?.ready && !c.port.eventDriven)) return false;
        }
        return true;
    }

    // Arbitrate only at burst, chop, block or list-node boundaries. Higher
    // channel number wins a tie. DPCR's top nibble reads back, but does
    // not give CPU bus accesses priority over a requesting DMA channel.
    choose(now: number) {
        if (this.locked >= 0) return this.locked;
        if (!this.active) return -1;
        let rank = 8;
        let selected = -1;
        for (let i = 6; i >= 0; i--) {
            const field = this.priority >>> (i * 4);
            if ((field & 8) && (field & 7) < rank && this.channels[i].ready(now)) {
                rank = field & 7;
                selected = i;
            }
        }
        return selected;
    }

    // Sample the source exactly once at grant. The destination, registers
    // and completion IRQ change only at the final clock of this word.
    begin(n: number) {
        const c = this.channels[n];
        if (c.mode === 3 || (c.mode !== 0 && (c.control & 0x100)) || (c.mode === 2 && !c.fromRam)) {
            throw new Error("Unsupported DMA" + n + " transfer mode");
        }
        if (n !== 6 && !(c.fromRam ? c.port?.write : c.port?.read)) {
            throw new Error("Missing DMA" + n + " peripheral");
        }
        if (this.locked < 0) c.begin();
        this.locked = n;
        this.failed = c.cursor >= 0x800000;
        if (this.failed) return 1;
        if (n === 6) this.data = c.words === 1 ? terminator : (c.cursor - 4) & 0xffffff;
        else if (c.fromRam) this.data = this.bus.read(c.cursor, 4);
        else this.data = c.port!.read!() >>> 0;
        return wordClocks[n];
    }

    finish(n: number, now: number) {
        const c = this.channels[n];
        if (this.failed) {
            this.setInterrupt(this.interrupt | 0x8000);
            this.cancel(n);
            return;
        }
        if (c.header) {
            c.header = false;
            c.next = this.data & 0xffffff;
            c.words = this.data >>> 24;
        } else {
            if (c.fromRam) c.port!.write!(this.data);
            else this.bus.write(c.cursor, 4, this.data);
            c.words--;
        }
        c.cursor = (c.cursor + (c.control & 2 ? -4 : 4)) & 0xffffff;
        if (c.mode === 0 && (c.control & 0x100)) {
            c.base = c.cursor;
            c.block = ((c.block & 0xffff0000) | c.words) >>> 0;
            if (!--c.window && c.words) {
                c.resume = now + 1 + (1 << ((c.control >>> 20) & 7));
                this.locked = -1;
            }
        }
        if (c.words) {
            // Compressed blocks can straddle a DMA burst. Release the bus
            // until MDEC drains input or produces more data, preserving MADR.
            if (n < 2 && c.mode === 1 && c.port?.ready?.(c.fromRam) === false) this.locked = -1;
            return;
        }

        this.locked = -1;
        let done = true;
        if (c.mode === 1) {
            c.base = c.cursor;
            c.block = (c.block - 0x10000) >>> 0;
            done = !(c.block >>> 16);
        } else if (c.mode === 2) {
            done = c.next === terminator;
            c.base = done ? terminator : c.next & 0xfffffc;
        }
        c.running = false;
        this.signal(n, done);
        if (done) this.cancel(n);
    }
}
