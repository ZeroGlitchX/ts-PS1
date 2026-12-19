import type { DmaPort } from "./dma.js";
import { Rasterizer } from "./rasterizer.js";
import { Scanout } from "./scanout.js";
import type { Interrupts, Timers } from "./timers.js";

function length(cmd: number) {
    switch (cmd >>> 5) {
        case 0: return cmd === 2 ? 3 : 1;
        case 1: {
            const vertices = cmd & 8 ? 4 : 3;
            return 1 + vertices * (cmd & 4 ? 2 : 1) + (cmd & 16 ? vertices - 1 : 0);
        }
        case 2: return cmd & 16 ? 4 : 3;
        case 3: return 2 + (cmd & 4 ? 1 : 0) + (cmd & 24 ? 0 : 1);
        case 4: return 4;
        case 5: case 6: return 3;
        default: return 1;
    }
}

export class Gpu implements DmaPort {
    readonly draw = new Rasterizer();
    readonly scan: Scanout;
    private readonly packet = new Uint32Array(12);
    private count = 0;
    private expected = 0;
    private continuation = false;
    private direction = 0;
    private interrupt = false;
    private latch = 0;
    private upload = false;
    private remaining = 0;
    private width = 0;
    private x = 0;
    private y = 0;
    private column = 0;

    constructor(private readonly irq: Interrupts, timers: Timers) {
        this.scan = new Scanout(this.draw.vram, timers);
    }

    private get reading() { return this.remaining > 0 && !this.upload; }
    get eventDriven() { return true; }

    ready(fromRam: boolean) {
        return fromRam ? (this.direction === 1 || this.direction === 2) && !this.reading :
            this.direction === 3 && this.reading;
    }

    get status() {
        const s = this.scan, mode = s.mode;
        const field = mode & 32 ? s.parity : 1;
        return ((this.draw.mode & 0x7ff) | (this.draw.mask << 11) | (field << 13) |
            ((mode & 64) << 10) | ((mode & 63) << 17) | (+s.disabled << 23) |
            (+this.interrupt << 24) | (+this.ready(this.direction !== 3) << 25) |
            (+(!this.count && !this.remaining) << 26) | (+this.reading << 27) |
            (+!this.reading << 28) | (this.direction << 29) | (s.oddLine << 31)) >>> 0;
    }

    // GP1 control. Resetting the command buffer also cancels a partial
    // image or polyline. Neither reset clears video memory.
    control(word: number) {
        const s = this.scan, cmd = (word >>> 24) & 63;
        switch (cmd) {
            case 0:
                this.clearPacket();
                this.latch = this.direction = 0;
                this.interrupt = false;
                s.disabled = true;
                s.origin = s.mode = 0;
                s.horizontal = 0xc00200;
                s.vertical = 0x40010;
                for (let i = 0xe1; i <= 0xe6; i++) this.draw.setting(i, 0);
                break;
            case 1: this.clearPacket(); return;
            case 2: this.interrupt = false; return;
            case 3: s.disabled = !!(word & 1); return;
            case 4: this.direction = word & 3; return;
            case 5: s.origin = word & 0x7ffff; return;
            case 6: s.horizontal = word & 0xffffff; break;
            case 7: s.vertical = word & 0xfffff; break;
            case 8: s.mode = word & 127; break;
            default:
                if ((cmd & 0x30) === 0x10) {
                    switch (word & 15) {
                        case 2: this.latch = this.draw.window; break;
                        case 3: this.latch = this.draw.start; break;
                        case 4: this.latch = this.draw.end; break;
                        case 5: this.latch = this.draw.offset; break;
                        case 7: this.latch = 2; break;
                        case 8: this.latch = 0; break;
                    }
                }
                return;
        }
        s.displayChanged();
    }

    private clearPacket() {
        this.count = this.remaining = 0;
        this.continuation = false;
    }

    private advance() {
        const at = (this.y << 10) | ((this.x + this.column) & 1023);
        if (++this.column === this.width) {
            this.column = 0;
            this.y = (this.y + 1) & 511;
        }
        this.remaining--;
        return at;
    }

    // GPUREAD is shared by CPU reads and DMA2. Pad an odd final word
    // without consuming the first pixel outside the requested rectangle.
    read() {
        if (this.reading) {
            const lo = this.draw.vram[this.advance()];
            const hi = this.remaining ? this.draw.vram[this.advance()] : 0;
            this.latch = (lo | (hi << 16)) >>> 0;
        }
        return this.latch;
    }

    // GP0 accepts a stream of words. DMA packet boundaries have no bearing
    // on command boundaries, and upload words are never decoded as commands.
    write(word: number) {
        if (this.upload && this.remaining) {
            this.draw.store(this.advance(), word & 0xffff);
            if (this.remaining) this.draw.store(this.advance(), word >>> 16);
            return;
        }
        if (this.continuation && this.count === 2 && (word & 0xf000f000) === 0x50005000) {
            this.clearPacket();
            return;
        }
        if (!this.count) this.expected = length(word >>> 24);
        const words = this.packet;
        words[this.count++] = word;
        if (this.count < this.expected) return;
        this.count = 0;
        const cmd = words[0] >>> 24, draw = this.draw;
        draw.skipParity = this.scan.doubleHeight && !this.scan.disabled && !(draw.mode & 1024) ?
            this.scan.oddLine : -1;
        switch (cmd >>> 5) {
            case 0:
                if (cmd === 2) draw.fill(words[0], words[1], words[2]);
                if (cmd === 31 && !this.interrupt) {
                    this.interrupt = true;
                    this.irq.request(1);
                }
                break;
            case 1: draw.polygon(cmd, words); break;
            case 2:
                draw.line(cmd, words);
                if (cmd & 8) {
                    // Retain only the shared endpoint of a variable-length line.
                    if (cmd & 16) words[0] = (cmd << 24) | (words[2] & 0xffffff);
                    words[1] = words[this.expected - 1];
                    this.count = 2;
                    this.continuation = true;
                }
                break;
            case 3: draw.rectangle(cmd, words); break;
            case 4: case 5: case 6: {
                const size = words[this.expected - 1];
                const width = ((size - 1) & 1023) + 1, height = (((size >>> 16) - 1) & 511) + 1;
                if (cmd < 0xa0) return draw.copy(words[1], words[2], width, height);
                this.x = words[1] & 1023;
                this.y = (words[1] >>> 16) & 511;
                this.column = 0;
                this.width = width;
                this.remaining = width * height;
                this.upload = cmd < 0xc0;
                break;
            }
            case 7: draw.setting(cmd, word); break;
        }
    }
}
