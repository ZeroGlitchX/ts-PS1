import type { Timers } from "./timers.js";

// The NTSC board keeps its oscillator even when software selects PAL timings.
const cpuHz = 33_868_800, videoHz = 53_693_175;
const divisors = [10, 8, 5, 4];
const expand = (value: number) => ((value & 31) << 3) | ((value & 31) >>> 2);

export interface Field {
    width: number;
    height: number;
    parity: number;
    pixels: Uint8Array;
    // Host hint only. Restored fields start without a paired display history.
    weave?: boolean;
}

export class Scanout {
    disabled = true;
    origin = 0;
    horizontal = 0xc00200;
    vertical = 0x40010;
    mode = 0;
    line = 0;
    parity = 0;
    fields = 0;
    next = 0;
    // A completed buffer stays valid through the following field.
    last?: Field;
    // Presentation only, excluded from snapshots. Keep the other half of
    // an interlaced picture even when two fields end in one host slice.
    #opposite?: Field;
    get opposite() { return this.#opposite; }
    private current?: Field;
    private spare?: Field;
    private sampled = false;
    private horizontalBlank = true;
    private verticalBlank = true;
    private clock = 0;
    private remainder = 0;
    private x = 0;
    private dot = 0;

    constructor(private readonly vram: Uint16Array, private readonly timers: Timers) {
        timers.setBlank(true, true, true);
        this.schedule();
    }

    get doubleHeight() { return (this.mode & 0x24) === 0x24; }
    // GPUSTAT.31 and the draw mask follow the VRAM source row. During
    // vertical blank the display returns to its origin on both fields.
    private get displayRow() {
        const originY = this.origin >>> 10;
        if (this.verticalBlank) return originY;
        const row = this.line - (this.vertical & 1023);
        return originY + (this.doubleHeight ? row * 2 + this.parity : row);
    }
    get oddLine() { return this.displayRow & 1; }

    private get divisor() { return this.mode & 64 ? 7 : divisors[this.mode & 3]; }
    private get period() { return this.mode & 8 ? 3406 : 3413; }
    private get lines() {
        if (this.mode & 32) return (this.mode & 8 ? 313 : 263) - this.parity;
        return this.mode & 8 ? 314 : 263;
    }

    private get dotSource() { return !!(this.timers.counters[0].mode & 0x100); }

    displayChanged() {
        // A new range can put the beam inside the active area right now.
        // Re-evaluate on the next clock, even if X1 is already behind us.
        this.dot %= this.divisor;
        this.next = this.clock + 1;
    }

    // Called after a clock-source change or a scheduled edge. The
    // preceding interval has already been consumed with the old parameters.
    schedule() {
        const start = this.horizontal & 4095, end = this.horizontal >>> 12;
        let distance = this.period - this.x;
        if (this.x < start) distance = Math.min(distance, start - this.x);
        if (this.x < end) distance = Math.min(distance, end - this.x);
        this.dot %= this.divisor;
        if (this.dotSource) distance = Math.min(distance, this.divisor - this.dot);
        this.next = this.clock + Math.max(1, Math.ceil((distance * cpuHz - this.remainder) / videoHz));
    }

    // The machine calls this at each scheduled edge and before changing
    // timing registers. Carry the oscillator remainder across host slices.
    sync(tick: number) {
        if (tick === this.clock) return;
        const total = (tick - this.clock) * videoHz + this.remainder;
        const elapsed = Math.floor(total / cpuHz);
        this.remainder = total - elapsed * cpuHz;
        this.clock = tick;
        this.x += elapsed;
        this.dot += elapsed;
        if (this.dot >= this.divisor) {
            this.dot %= this.divisor;
            if (this.dotSource) this.timers.dotClock();
        }
        if (this.x >= this.period) {
            this.x -= this.period;
            this.sampled = false;
            if (++this.line >= this.lines) {
                const completed = this.current ?? this.allocate();
                const previous = this.last;
                if (completed.weave && previous?.weave && previous.parity !== completed.parity &&
                    previous.width === completed.width && previous.height === completed.height) {
                    this.spare = this.#opposite;
                    this.#opposite = previous;
                } else {
                    this.spare = previous;
                    this.#opposite = undefined;
                }
                this.last = completed;
                this.current = undefined;
                this.fields++;
                this.line = 0;
                this.parity = this.mode & 32 ? this.parity ^ 1 : 0;
            }
        }
        const h = this.x < (this.horizontal & 4095) || this.x >= (this.horizontal >>> 12);
        const v = this.line < (this.vertical & 1023) || this.line >= (this.vertical >>> 10);
        if (h !== this.horizontalBlank || v !== this.verticalBlank) {
            this.timers.setBlank(h, v);
            this.horizontalBlank = h;
            this.verticalBlank = v;
        }
        if (!v && !h && !this.sampled) {
            this.sampled = true;
            this.sampleLine();
        }
        this.schedule();
    }

    private allocate(weave = false): Field {
        const span = (this.horizontal >>> 12) - (this.horizontal & 4095);
        const width = Math.max(0, (Math.floor(span / this.divisor) + 2) & ~3);
        const height = Math.max(0, Math.min(this.vertical >>> 10, this.lines) - (this.vertical & 1023));
        if (this.spare && this.spare.width === width && this.spare.height === height) {
            this.spare.parity = this.parity;
            this.spare.weave = weave;
            this.spare.pixels.fill(0);
            return this.spare;
        }
        return { width, height, parity: this.parity, pixels: new Uint8Array(width * height * 3), weave };
    }

    private sampleLine() {
        const field = this.current ??= this.allocate(this.doubleHeight);
        if (this.disabled || !this.doubleHeight) field.weave = false;
        const row = this.line - (this.vertical & 1023);
        if (this.disabled || row >= field.height) return;
        const base = (this.displayRow & 511) * 1024;
        const x = this.origin & 1023;
        let out = row * field.width * 3;
        if (this.mode & 16) {
            // RGB888 is a byte stream packed into little-endian VRAM words.
            for (let i = 0; i < field.width * 3; i++) {
                const word = this.vram[base + ((x + (i >>> 1)) & 1023)];
                field.pixels[out++] = word >>> ((i & 1) * 8);
            }
        } else {
            for (let i = 0; i < field.width; i++) {
                const pixel = this.vram[base + ((x + i) & 1023)];
                field.pixels[out++] = expand(pixel);
                field.pixels[out++] = expand(pixel >>> 5);
                field.pixels[out++] = expand(pixel >>> 10);
            }
        }
    }
}
