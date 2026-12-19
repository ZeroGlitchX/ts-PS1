import { Reverb } from "./reverb.js";
import { SoundRam } from "./soundRam.js";
import type { Interrupts } from "./timers.js";
import { clip, scale, signed, Voice, Volume } from "./voice.js";

export const sampleClocks = 768;
export const sampleRate = 44100;
export const spuBase = 0x1f801c00;
export type StereoSink = (clock: number, left: number, right: number) => void;

export class Spu {
    readonly ram: SoundRam;
    private readonly regs = new Uint16Array(0x140);
    private readonly voices = Array.from({ length: 24 }, (_, n) =>
        new Voice(this.regs.subarray(8 * n, 8 * n + 8)));
    private readonly left = new Volume();
    private readonly right = new Volume();
    private readonly reverb: Reverb;
    private capture = 0;
    private noise = 0;
    private noiseTimer = 0;
    private on = 0;
    private off = 0;
    private sampleAt = sampleClocks;
    // Raw stereo inputs for the CD decoder and expansion port. Producers
    // replace these values before each sample. Capture precedes routing.
    cdLeft = 0;
    cdRight = 0;
    extLeft = 0;
    extRight = 0;
    output?: StereoSink;
    cdInput?: () => void;

    constructor(irq?: Pick<Interrupts, "request">) {
        this.ram = new SoundRam(irq);
        this.reverb = new Reverb(this.ram, this.regs.subarray(0x1c0 / 2, 0x200 / 2));
    }

    get next() { return Math.min(this.sampleAt, this.ram.next); }

    private mask(offset: number) {
        return this.regs[offset / 2] | ((this.regs[offset / 2 + 1] & 255) << 16);
    }

    private readHalf(offset: number) {
        if (offset === 0x1ae) {
            const half = (this.regs[0x1ac / 2] & 12) && this.capture >= 256;
            return (this.regs[0x1aa / 2] & 63) | this.ram.status | (half ? 0x800 : 0);
        }
        if (offset === 0x1b8) return this.left.level & 65535;
        if (offset === 0x1ba) return this.right.level & 65535;
        if (offset >= 0x200 && offset < 0x260) {
            const voice = this.voices[(offset - 0x200) >>> 2];
            return (offset & 2 ? voice.right : voice.left).level & 65535;
        }
        return this.regs[offset / 2];
    }

    read(address: number) {
        const offset = address - spuBase;
        return (this.readHalf(offset) | (this.readHalf(offset + 2) << 16)) >>> 0;
    }

    private writeHalf(offset: number, value: number, now: number) {
        switch (offset) {
            case 0x188: this.on |= value; break;
            case 0x18a: this.on |= (value & 255) << 16; break;
            case 0x18c: this.off |= value; break;
            case 0x18e: this.off |= (value & 255) << 16; break;
            case 0x19c: case 0x19e: case 0x1ae: return;
            case 0x1a2: this.reverb.seek(value); break;
            case 0x1a4: this.ram.address = value; break;
            case 0x1a6: this.ram.seek(value); break;
            case 0x1a8: this.ram.enqueue(value, now); return;
            case 0x1aa:
                this.ram.control(value, now);
                if (!(value & 0x8000)) {
                    for (const voice of this.voices) voice.silence();
                    this.on = this.off = 0;
                }
                break;
            case 0x1b8: case 0x1ba: return;
            default:
                if (offset >= 0x200 && offset < 0x260) return;
        }
        this.regs[offset / 2] = value;
    }

    write(address: number, data: number, lanes: number, now: number) {
        const offset = address - spuBase;
        if (lanes & 255) this.writeHalf(offset, data & 65535, now);
        if (lanes & 0xff0000) this.writeHalf(offset + 2, data >>> 16, now);
    }

    private clockNoise(control: number) {
        this.noiseTimer -= 4 + ((control >>> 8) & 3);
        if (this.noiseTimer >= 0) return;
        const period = 0x20000 >>> ((control >>> 10) & 15);
        this.noiseTimer += period;
        if (this.noiseTimer < 0) this.noiseTimer += period;
        const n = this.noise;
        const bit = ((n >> 15) ^ (n >> 12) ^ (n >> 11) ^ (n >> 10) ^ 1) & 1;
        this.noise = signed((n << 1) | bit);
    }

    private mix(clock: number) {
        this.cdInput?.();
        const regs = this.regs, control = regs[0x1aa / 2];
        let left = 0, right = 0, sendL = 0, sendR = 0;
        let voice1 = 0, voice3 = 0;
        const capture = !!(regs[0x1ac / 2] & 12);
        if (control & 0x8000) {
            this.clockNoise(control);
            const modulation = this.mask(0x190), noise = this.mask(0x194), echo = this.mask(0x198);
            let previous = 0, ended = 0;
            for (let n = 0; n < 24; n++) {
                const voice = this.voices[n], bit = 1 << n;
                if (this.off & bit) voice.keyOff();
                if (this.on & bit) voice.keyOn();
                previous = voice.sample(this.ram, modulation & bit ? previous : 0,
                    noise & bit ? this.noise : undefined);
                if (n === 1) voice1 = previous;
                if (n === 3) voice3 = previous;
                if (voice.ended) ended |= bit;
                const l = scale(previous, voice.left.tick(regs[8 * n]));
                const r = scale(previous, voice.right.tick(regs[8 * n + 1]));
                left += l;
                right += r;
                if (echo & bit) {
                    sendL += l;
                    sendR += r;
                }
            }
            regs[0x19c / 2] = ended;
            regs[0x19e / 2] = ended >>> 16;
            this.on = this.off = 0;
        }
        if (capture) {
            this.ram.write(this.capture, this.cdLeft);
            this.ram.write(this.capture + 512, this.cdRight);
            this.ram.write(this.capture + 1024, voice1);
            this.ram.write(this.capture + 1536, voice3);
            this.capture = (this.capture + 1) & 511;
        }
        if (!(control & 0x4000)) left = right = sendL = sendR = 0;
        if (control & 1) {
            const l = scale(this.cdLeft, signed(regs[0x1b0 / 2]));
            const r = scale(this.cdRight, signed(regs[0x1b2 / 2]));
            left += l;
            right += r;
            if (control & 4) { sendL += l; sendR += r; }
        }
        if (control & 2) {
            const l = scale(this.extLeft, signed(regs[0x1b4 / 2]));
            const r = scale(this.extRight, signed(regs[0x1b6 / 2]));
            left += l;
            right += r;
            if (control & 8) { sendL += l; sendR += r; }
        }
        if (control & 0x8000) {
            this.reverb.tick(sendL, sendR, !!(control & 128));
            left += scale(this.reverb.left, signed(regs[0x184 / 2]));
            right += scale(this.reverb.right, signed(regs[0x186 / 2]));
        }
        left = scale(clip(left), this.left.tick(regs[0x180 / 2]));
        right = scale(clip(right), this.right.tick(regs[0x182 / 2]));
        this.output?.(clock, clip(left), clip(right));
    }

    // One stereo pair every 768 CPU clocks, even during silence. A pending
    // transfer at the sample boundary reaches RAM before that sample reads it.
    advance(clock: number) {
        if (clock === this.ram.next) this.ram.advance(clock);
        if (clock === this.sampleAt) {
            this.sampleAt += sampleClocks;
            this.mix(clock);
        }
    }
}
