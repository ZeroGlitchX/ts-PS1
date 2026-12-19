import type { Sector } from "./disc.js";
import type { Spu } from "./spu.js";
import { clip } from "./voice.js";

// Seven phases, newest sample first. Q15 coefficients from the PSX-SPX
// CD-ROM XA interpolation measurements. Each phase consumes 29 history taps.
const taps = Int16Array.of(
    0, 0, 0, 0, 0, -2, 10, -34, 65, -84, 52, 9, -266, 1024, -2680, 9036, 26516, -6016, 3021, -1571, 848, -365, 107, 10, -16, 17, -8, 3, -1,
    0, 0, 0, -2, 0, 3, -19, 60, -75, 162, -227, 306, -67, -615, 3229, 29883, -4532, 2488, -1471, 882, -424, 166, -27, 5, 6, -8, 3, -1, 0,
    0, 0, -1, 3, -2, -5, 31, -74, 179, -402, 689, -926, 1272, -1446, 31033, -1446, 1272, -926, 689, -402, 179, -74, 31, -5, -2, 3, -1, 0, 0,
    0, -1, 3, -8, 6, 5, -27, 166, -424, 882, -1471, 2488, -4532, 29883, 3229, -615, -67, 306, -227, 162, -75, 60, -19, 3, 0, -2, 0, 0, 0,
    -1, 3, -8, 17, -16, 10, 107, -365, 848, -1571, 3021, -6016, 26516, 9036, -2680, 1024, -266, 9, 52, -84, 65, -34, 10, -1, 0, 1, 0, 0, 0,
    2, -8, 16, -35, 43, 26, -235, 635, -1352, 2810, -5882, 21472, 15367, -4681, 2062, -839, 347, -68, -23, 70, -35, 17, -5, 0, 0, 0, 0, 0, 0,
    -5, 17, -35, 70, -23, -68, 347, -839, 2062, -4681, 15367, 21472, -5882, 2810, -1352, 635, -235, 26, 43, -35, 16, -8, 2, 0, 0, 0, 0, 0, 0);
const positive = [0, 60, 115, 98], negative = [0, 0, -52, -55];

class XaChannel {
    private last = 0;
    private older = 0;
    private position = 0;
    private readonly history = new Int16Array(32);

    reset() {
        this.last = this.older = this.position = 0;
        this.history.fill(0);
    }

    decode(header: number, sample: number) {
        const filter = (header >> 4) & 3, shift = header & 15;
        const level = sample >> (shift > 12 ? 9 : shift);
        const next = level + ((this.last * positive[filter] + this.older * negative[filter] + 32) >> 6);
        this.older = this.last;
        return this.last = clip(next);
    }

    push(sample: number) { this.history[this.position++ & 31] = sample; }

    interpolate(phase: number) {
        let sum = 0;
        for (let j = 0; j < 29; j++) {
            sum += this.history[(this.position - 1 - j) & 31] * taps[phase * 29 + j];
        }
        return clip(Math.floor((sum + 16384) / 32768));
    }
}

// The drive supplies sectors in bursts. Consume exactly one pair per SPU
// sample, retaining predictor and filter history across intervening data.
export class CdAudio {
    private readonly pcm = new Int16Array(32768);
    private readonly left = new XaChannel();
    private readonly right = new XaChannel();
    private readonly samples = new Int16Array(4032);
    private start = 0;
    private end = 0;
    get available() { return (this.end - this.start) / 2; }

    reset() {
        this.start = this.end = 0;
        this.left.reset();
        this.right.reset();
    }

    private append(l: number, r: number) {
        if (this.end - this.start >= this.pcm.length) this.start += 2;
        this.pcm[this.end++ & 32767] = l;
        this.pcm[this.end++ & 32767] = r;
    }

    enqueue(sector: Sector) {
        const { raw, mode } = sector;
        if (mode === 0) {
            const pcm = new DataView(raw.buffer, raw.byteOffset, 2352);
            for (let i = 0; i < 2352; i += 4) this.append(pcm.getInt16(i, true), pcm.getInt16(i + 2, true));
            return;
        }
        if (mode !== 2 || (raw[18] & 0x44) !== 0x44) return;
        const coding = raw[19], stereo = !!(coding & 1), half = !!(coding & 4), wide = !!(coding & 16);
        const units = wide ? 4 : 8;
        for (let group = 0; group < 18; group++) {
            const offset = 24 + 128 * group;
            for (let unit = 0; unit < units; unit++) {
                const channel = stereo && (unit & 1) ? this.right : this.left;
                const header = raw[offset + 4 + unit];
                let dest = (group * units + unit) * 28;
                if (stereo && (unit & 1)) dest -= 27;
                for (let j = 0; j < 28; j++) {
                    const base = offset + 16 + j * 4;
                    const sample = wide ? (raw[base + unit] << 24) >> 16 :
                        (raw[base + (unit >> 1)] << (unit & 1 ? 24 : 28)) >> 16 & ~4095;
                    this.samples[dest] = channel.decode(header, sample);
                    dest += stereo ? 2 : 1;
                }
            }
        }
        // At half rate, hold each decoded sample for two input periods.
        let count = 0;
        for (let i = 0; i < units * 28 * 18; i += stereo ? 2 : 1) {
            for (let repeat = half ? 2 : 1; repeat; repeat--) {
                this.left.push(this.samples[i]);
                this.right.push(this.samples[stereo ? i + 1 : i]);
                if (++count !== 6) continue;
                count = 0;
                for (let p = 0; p < 7; p++) this.append(this.left.interpolate(p), this.right.interpolate(p));
            }
        }
    }

    sample(spu: Pick<Spu, "cdLeft" | "cdRight">, volume: Uint8Array, muted: boolean) {
        let l = 0, r = 0;
        if (this.start < this.end) {
            l = this.pcm[this.start++ & 32767];
            r = this.pcm[this.start++ & 32767];
        }
        // Register order is LL, LR, RR, RL. 80h is unity. Muting keeps time.
        spu.cdLeft = muted ? 0 : clip((l * volume[0] + r * volume[3]) >> 7);
        spu.cdRight = muted ? 0 : clip((l * volume[1] + r * volume[2]) >> 7);
    }
}
