import type { SoundRam } from "./soundRam.js";
import { clip, scale, signed } from "./voice.js";

// The 39-tap half-band filter has zero odd taps except for the center.
// Fold the symmetric pairs, using a 64-sample history on each channel.
const taps = [-1, 2, -10, 35, -103, 266, -616, 1332, -2960, 10246];

function filter(history: Int16Array, at: number, up: boolean) {
    let sum = history[(at - 19) & 63] * 16384;
    for (let k = 0; k < taps.length; k++) {
        sum += taps[k] * (history[(at - 2 * k) & 63] + history[(at - 38 + 2 * k) & 63]);
    }
    return clip(Math.floor(sum / (up ? 16384 : 32768)));
}

export class Reverb {
    private base = 0;
    private cursor = 0;
    private at = 0;
    private readonly input = [new Int16Array(64), new Int16Array(64)];
    private readonly output = [new Int16Array(64), new Int16Array(64)];
    private readonly half = new Int16Array(2);
    private readonly wet = new Int16Array(2);
    left = 0;
    right = 0;

    constructor(private readonly ram: SoundRam, private readonly regs: Uint16Array) {}

    seek(value: number) { this.base = this.cursor = value * 4; }

    private address(offset: number, previous = 0) {
        const length = 0x40000 - this.base;
        const relative = this.cursor - this.base + 4 * offset - previous;
        return this.base + ((relative % length) + length) % length;
    }

    private read(reg: number, previous = 0) {
        return this.ram.read(this.address(this.regs[reg], previous));
    }

    private reflect(dest: number, source: number, input: number) {
        const wall = scale(this.read(source), signed(this.regs[7]));
        const prior = this.read(dest, 1);
        const feedback = signed(this.regs[2]);
        const value = prior + Math.floor((input + wall - prior) * feedback / 32768);
        return clip(feedback === -32768 ? -value : value);
    }

    // Indices are halfword offsets within the reverb register bank at 1DC0.
    private process(side: number, enabled: boolean) {
        const r = this.regs, ram = this.ram;
        const input = scale(this.half[side], signed(r[30 + side]));
        const same = this.reflect(10 + side, 16 + side, input);
        const cross = this.reflect(18 + side, 24 + (side ^ 1), input);
        if (enabled) ram.write(this.address(r[10 + side]), same);
        const first = this.read(12 + side);
        if (enabled) ram.write(this.address(r[18 + side]), cross);
        let mix = scale(first, signed(r[3])) + scale(this.read(14 + side), signed(r[4])) +
            scale(this.read(20 + side), signed(r[5])) + scale(this.read(22 + side), signed(r[6]));
        const delayed1 = ram.read(this.address(r[26 + side] - r[0]));
        const delayed2 = ram.read(this.address(r[28 + side] - r[1]));
        const ap1 = clip(mix - scale(delayed1, signed(r[8])));
        mix = delayed1 + scale(ap1, signed(r[8]));
        const ap2 = clip(mix - scale(delayed2, signed(r[9])));
        if (enabled) {
            ram.write(this.address(r[26 + side]), ap1);
            ram.write(this.address(r[28 + side]), ap2);
        }
        return clip(delayed2 + scale(ap2, signed(r[9])));
    }

    tick(left: number, right: number, enabled: boolean) {
        const at = this.at, side = at & 1;
        this.input[0][at] = clip(left);
        this.input[1][at] = clip(right);
        if (!side) {
            this.half[0] = filter(this.input[0], at, false);
            this.half[1] = filter(this.input[1], at, false);
        }
        // Alternate the calculation but keep stereo pairs in phase on output.
        this.wet[side] = this.process(side, enabled);
        if (side && ++this.cursor === 0x40000) this.cursor = this.base;
        this.output[0][at] = side ? this.wet[0] : 0;
        this.output[1][at] = side ? this.wet[1] : 0;
        this.left = filter(this.output[0], at, true);
        this.right = filter(this.output[1], at, true);
        this.at = (at + 1) & 63;
    }
}
