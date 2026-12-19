import { MemoryCard } from "./card.js";
import { Pad } from "./pad.js";
import type { Interrupts } from "./timers.js";

export interface SerialEvent {
    tick: number;
    port: number;
    event: "select" | "deselect" | "byte" | "ack" | "release";
    tx?: number;
    rx?: number;
}

// Nominal controller response delay and active-low pulse, in CPU clocks.
// Controller revisions differ. Keep these separate from the programmable baud.
const ackDelay = 338, ackWidth = 96;

export class Sio0 {
    readonly pads = [new Pad(), new Pad()] as const;
    readonly cards = [new MemoryCard(), new MemoryCard()] as const;
    private target = 0;
    trace?: (event: SerialEvent) => void;
    next = Infinity;
    private mode = 0;
    private control = 0;
    private baud = 0;
    private baudStart = 0;
    private pending = -1;
    private latchedEnable = false;
    private shifting = -1;
    private readyAt = Infinity;
    private byteAt = Infinity;
    private ackAt = Infinity;
    private dsr = false;
    private interrupt = false;
    private readonly rx = new Uint8Array(8);
    private head = 0;
    private count = 0;

    constructor(private readonly irq: Interrupts) {}

    private get port() { return (this.control >>> 13) & 1; }
    private get bitClocks() {
        const rate = this.mode & 3;
        return Math.max(1, (this.baud * (rate === 3 ? 64 : rate === 2 ? 16 : 1)) & ~1);
    }

    private update() {
        this.next = Math.min(this.readyAt, this.byteAt, this.ackAt);
        if (this.interrupt) return;
        const threshold = 1 << ((this.control >>> 8) & 3);
        if (((this.control & 0x1000) && this.dsr) ||
            ((this.control & 0x800) && this.count >= threshold) ||
            ((this.control & 0x400) && this.pending < 0 && this.readyAt === Infinity)) {
            this.interrupt = true;
            this.irq.request(7);
        }
    }

    private start(now: number) {
        if (this.pending < 0 || this.shifting >= 0 || (!(this.control & 1) && !this.latchedEnable)) return;
        this.shifting = this.pending;
        this.pending = -1;
        this.latchedEnable = false;
        this.readyAt = now + 1;
        const bits = 5 + ((this.mode >>> 2) & 3) + ((this.mode >>> 4) & 1);
        this.byteAt = now + bits * this.bitClocks;
    }

    private cancel(now: number) {
        this.pads[this.port].deselect();
        this.cards[this.port].deselect();
        this.target = 0;
        if (this.control & 2) this.trace?.({ tick: now, event: "deselect", port: this.port });
        this.pending = this.shifting = -1;
        this.dsr = this.latchedEnable = false;
        this.readyAt = this.byteAt = this.ackAt = Infinity;
    }

    // The shift register and TX holding byte are separate. A host slice can
    // end between receive-ready, ACK assertion and the end of the ACK pulse.
    advance(now: number) {
        if (now === this.readyAt) this.readyAt = Infinity;
        if (now === this.ackAt) {
            this.dsr = !this.dsr;
            this.ackAt = this.dsr ? now + ackWidth : Infinity;
            this.trace?.({ tick: now, event: this.dsr ? "ack" : "release", port: this.port });
        }
        if (now === this.byteAt) {
            const tx = this.shifting;
            if ((this.control & 2) && !this.target) this.target = tx === 0x81 ? 2 : 1;
            const device = this.target === 2 ? this.cards[this.port] : this.pads[this.port];
            const rx = (this.control & 2) && this.target > 0 ? device.exchange(tx) : 255;
            if (this.control & 6) {
                this.rx[(this.head + Math.min(this.count, 7)) & 7] = rx;
                if (this.count < 8) this.count++;
                this.control &= ~4;
            }
            this.trace?.({ tick: now, event: "byte", port: this.port, tx, rx });
            if (!device.more && this.target) this.target = -1;
            if ((this.control & 2) && device.more && this.ackAt === Infinity) {
                this.ackAt = now + ackDelay + (this.target === 2 ? this.cards[this.port].delay : 0);
            }
            this.shifting = -1;
            this.byteAt = Infinity;
            this.start(now);
        }
        this.update();
    }

    read(address: number, mask: number, now: number) {
        switch (address & 15) {
            case 0: {
                let word = 0;
                for (let i = 0; i < Math.min(this.count, 4); i++) {
                    word |= this.rx[(this.head + i) & 7] << (8 * i);
                }
                const consumed = Math.min(this.count, mask === 0xffffffff ? 4 : 1);
                this.head = (this.head + consumed) & 7;
                this.count -= consumed;
                return word >>> 0;
            }
            case 4: {
                const half = this.bitClocks >>> 1;
                const remaining = half ? half - ((now - this.baudStart) % half) : 0;
                const ready = this.pending < 0 && this.readyAt === Infinity;
                return (+ready | (this.count ? 2 : 0) | (ready && this.shifting < 0 ? 4 : 0) |
                    (+this.dsr << 7) | (+this.interrupt << 9) | (remaining << 11)) >>> 0;
            }
            case 8: return (this.control << 16) | this.mode;
            default: return this.baud << 16;
        }
    }

    write(address: number, data: number, mask: number, now: number) {
        switch (address & 15) {
            case 0:
                if (mask & 255) {
                    this.pending = data & 255;
                    this.latchedEnable = !!(this.control & 1);
                }
                break;
            case 8: {
                this.mode = ((this.mode & ~mask) | data) & 0x13f;
                if (!(mask >>> 16)) break;
                const control = (this.control & ~(mask >>> 16)) | (data >>> 16);
                if (control & 0x40) {
                    this.cancel(now);
                    this.mode = this.control = this.baud = this.count = this.head = 0;
                    this.interrupt = false;
                    break;
                }
                const selection = (control ^ this.control) & 0x2002;
                if (selection && (this.control & 2)) this.cancel(now);
                if (control & 16) this.interrupt = false;
                this.control = control & 0x3f07;
                if (selection && (control & 2)) {
                    this.trace?.({ tick: now, event: "select", port: this.port });
                }
                break;
            }
            case 12:
                this.baud = (this.baud & ~(mask >>> 16)) | (data >>> 16);
                this.baudStart = now;
                break;
        }
        this.start(now);
        this.update();
    }
}
