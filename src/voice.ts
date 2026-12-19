import type { SoundRam } from "./soundRam.js";

export const signed = (value: number) => value << 16 >> 16;
export const clip = (value: number) => Math.max(-32768, Math.min(32767, value));
export const scale = (sample: number, gain: number) => sample * gain >> 15;

// Fixed interpolation ROM values (PSX-SPX, SPU ADPCM Pitch). Each phase
// uses two mirrored pairs. A normalized Gaussian would change the gain.
const weights = new Int16Array([
    -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
    0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 3, 3,
    3, 4, 4, 5, 5, 6, 7, 7, 8, 9, 9, 10, 11, 12, 13, 14,
    15, 16, 17, 18, 19, 21, 22, 24, 25, 27, 28, 30, 32, 33, 35, 37,
    39, 41, 44, 46, 48, 51, 53, 56, 58, 61, 64, 67, 70, 73, 77, 80,
    84, 87, 91, 95, 99, 103, 107, 111, 116, 120, 125, 130, 135, 140, 145, 150,
    156, 161, 167, 173, 179, 186, 192, 199, 205, 212, 219, 227, 234, 242, 250, 257,
    266, 274, 283, 291, 300, 309, 319, 328, 338, 348, 358, 369, 379, 390, 401, 412,
    424, 436, 448, 460, 473, 485, 498, 512, 525, 539, 553, 567, 582, 597, 612, 627,
    643, 659, 675, 692, 708, 726, 743, 761, 779, 797, 816, 835, 854, 874, 894, 914,
    935, 956, 977, 999, 1020, 1043, 1066, 1089, 1112, 1136, 1160, 1184, 1209, 1234, 1260, 1286,
    1312, 1339, 1366, 1394, 1422, 1450, 1479, 1508, 1537, 1567, 1598, 1628, 1660, 1691, 1723, 1756,
    1789, 1822, 1856, 1890, 1924, 1959, 1995, 2031, 2067, 2104, 2141, 2179, 2217, 2256, 2295, 2334,
    2374, 2415, 2456, 2497, 2539, 2582, 2624, 2668, 2712, 2756, 2801, 2846, 2892, 2938, 2985, 3032,
    3079, 3128, 3176, 3225, 3275, 3325, 3376, 3427, 3479, 3531, 3584, 3637, 3691, 3745, 3799, 3855,
    3910, 3967, 4023, 4081, 4138, 4197, 4255, 4315, 4374, 4435, 4495, 4557, 4619, 4681, 4744, 4807,
    4871, 4935, 5000, 5065, 5131, 5197, 5264, 5332, 5399, 5468, 5536, 5606, 5676, 5746, 5817, 5888,
    5959, 6032, 6104, 6177, 6251, 6325, 6400, 6475, 6550, 6626, 6702, 6779, 6856, 6934, 7012, 7091,
    7170, 7249, 7329, 7409, 7490, 7571, 7653, 7735, 7817, 7900, 7983, 8066, 8150, 8234, 8319, 8404,
    8489, 8575, 8661, 8748, 8834, 8922, 9009, 9097, 9185, 9273, 9362, 9451, 9541, 9630, 9720, 9811,
    9901, 9992, 10083, 10174, 10266, 10358, 10450, 10542, 10635, 10727, 10820, 10913, 11007, 11100, 11194, 11288,
    11382, 11476, 11571, 11665, 11760, 11855, 11950, 12045, 12140, 12236, 12331, 12427, 12522, 12618, 12714, 12809,
    12905, 13001, 13097, 13193, 13289, 13385, 13481, 13577, 13673, 13769, 13865, 13961, 14056, 14152, 14248, 14343,
    14439, 14534, 14630, 14725, 14820, 14915, 15010, 15104, 15199, 15293, 15387, 15481, 15575, 15669, 15762, 15855,
    15948, 16041, 16133, 16226, 16317, 16409, 16500, 16592, 16682, 16773, 16863, 16953, 17042, 17131, 17220, 17308,
    17396, 17484, 17571, 17658, 17744, 17830, 17916, 18001, 18086, 18170, 18254, 18337, 18420, 18502, 18584, 18665,
    18746, 18826, 18905, 18985, 19063, 19141, 19219, 19295, 19372, 19447, 19522, 19597, 19671, 19744, 19816, 19888,
    19959, 20030, 20100, 20169, 20238, 20306, 20373, 20439, 20505, 20570, 20634, 20698, 20760, 20822, 20884, 20944,
    21004, 21063, 21121, 21178, 21235, 21290, 21345, 21399, 21452, 21505, 21556, 21607, 21657, 21706, 21754, 21801,
    21848, 21893, 21938, 21982, 22025, 22066, 22107, 22148, 22187, 22225, 22262, 22299, 22334, 22369, 22402, 22435,
    22467, 22498, 22527, 22556, 22584, 22611, 22637, 22662, 22686, 22709, 22731, 22752, 22772, 22791, 22809, 22826,
    22842, 22857, 22872, 22885, 22897, 22908, 22918, 22927, 22935, 22942, 22948, 22953, 22957, 22960, 22962, 22963
]);

const first = [0, 60, 115, 98, 122];
const second = [0, 0, -52, -55, -60];

// ADSR and volume sweeps use the same 15-bit rate accumulator.
class Ramp {
    counter = 0;

    step(level: number, rate: number, down: boolean, exponential: boolean, negative = false) {
        if (rate === 127) return level;
        const shift = rate >>> 2;
        let amount = 7 - (rate & 3);
        if (down && exponential) negative = false;
        if (negative !== down) amount = ~amount;
        amount <<= Math.max(0, 11 - shift);
        let increment = 0x8000 >>> Math.max(0, shift - 11);
        if (exponential) {
            if (down) amount = scale(amount, level);
            else if (level > 0x6000) {
                amount >>= shift < 10 ? 2 : shift === 10 ? 1 : 0;
                increment >>= shift > 10 ? 2 : shift === 10 ? 1 : 0;
            }
        }
        this.counter += Math.max(1, increment);
        if (this.counter < 0x8000) return level;
        this.counter = 0;
        const result = clip(level + amount);
        return !down ? result : negative ? Math.min(0, result) : Math.max(0, result);
    }
}

export class Volume extends Ramp {
    level = 0;
    tick(reg: number) {
        if (!(reg & 0x8000)) {
            this.counter = 0;
            this.level = signed(reg * 2);
        } else this.level = this.step(this.level, reg & 127, !!(reg & 0x2000), !!(reg & 0x4000), !!(reg & 0x1000));
        return this.level;
    }
}

enum Phase { Idle, Attack, Decay, Sustain, Release }

export class Voice {
    readonly left = new Volume();
    readonly right = new Volume();
    ended = false;
    private readonly envelope = new Ramp();
    private phase = Phase.Idle;
    private delay = 0;
    private address = -1;
    private position = 0;
    private header = 0;
    private decoded = 0;
    // Three history values followed by 28 samples from this block.
    private readonly pcm = new Int16Array(31);

    constructor(private readonly regs: Uint16Array) {}

    keyOn() {
        this.address = (this.regs[3] & 0xfffe) * 4;
        this.ended = false;
        this.decoded = 0;
        this.pcm.fill(0);
        this.position = 3 << 12;
        this.delay = 4;
        this.regs[6] = this.envelope.counter = 0;
        this.phase = Phase.Attack;
    }

    keyOff() {
        if (this.phase === Phase.Idle || this.phase === Phase.Release) return;
        this.phase = Phase.Release;
        this.envelope.counter = this.delay = 0;
    }

    silence() {
        this.phase = Phase.Idle;
        this.regs[6] = this.delay = 0;
    }

    private adsr() {
        const low = this.regs[4], high = this.regs[5];
        let value = signed(this.regs[6]);
        const ramp = this.envelope;
        switch (this.phase) {
            case Phase.Attack:
                value = ramp.step(value, (low >>> 8) & 127, false, !!(low & 0x8000));
                if (value === 32767) this.phase = Phase.Decay;
                break;
            case Phase.Decay:
                value = ramp.step(value, (low >>> 2) & 60, true, true);
                if (value <= ((low & 15) + 1) * 2048) this.phase = Phase.Sustain;
                break;
            case Phase.Sustain:
                value = ramp.step(value, (high >>> 6) & 127, !!(high & 0x4000), !!(high & 0x8000));
                break;
            case Phase.Release:
                if ((high & 31) !== 31) value = ramp.step(value, (high & 31) * 4, true, !!(high & 32));
                if (value === 0) this.phase = Phase.Idle;
                break;
        }
        this.regs[6] = value;
    }

    // Read each compressed halfword as the voice reaches it. Decoder
    // history survives block changes, including jumps to a repeat address.
    private decode(ram: SoundRam, through: number) {
        const pcm = this.pcm;
        if (!this.decoded) {
            this.header = ram.read(this.address);
            if (this.header & 0x400) this.regs[7] = this.address >>> 2;
        }
        const filter = (this.header >>> 4) & 15, range = this.header & 15;
        const shift = range > 12 ? 9 : range;
        const a = first[filter] ?? 0, b = second[filter] ?? 0;
        while (this.decoded <= through) {
            let word = ram.read(this.address + 1 + (this.decoded >>> 2));
            for (let i = 0; i < 4; i++, word >>>= 4) {
                const n = 3 + this.decoded++;
                const residual = signed(word << 12) >> shift;
                pcm[n] = clip(residual + ((a * pcm[n - 1] + b * pcm[n - 2] + 32) >> 6));
            }
        }
    }

    private interpolate(index: number) {
        const p = (this.position >>> 4) & 255, s = this.pcm;
        // Preserve one fractional bit from each tap until the final sum.
        return ((weights[255 - p] * s[index] >> 14) + (weights[511 - p] * s[index + 1] >> 14) +
            (weights[256 + p] * s[index + 2] >> 14) + (weights[p] * s[index + 3] >> 14)) >> 1;
    }

    sample(ram: SoundRam, modulator: number, noise: number | undefined) {
        if (this.address < 0) return 0;
        const index = this.position >>> 12;
        if (index >= this.decoded) this.decode(ram, index);
        if (this.delay) {
            this.delay--;
            return 0;
        }
        const output = this.phase === Phase.Idle ? 0 :
            scale(noise ?? this.interpolate(index), signed(this.regs[6]));
        if (this.phase !== Phase.Idle) this.adsr();
        let pitch = this.regs[2];
        if (modulator) pitch = (signed(pitch) * (32768 + modulator) >> 15) & 65535;
        this.position += Math.min(0x4000, pitch);
        if (this.position >= (28 << 12)) {
            this.position -= 28 << 12;
            this.pcm.copyWithin(0, 28);
            this.decoded = 0;
            if (this.header & 0x100) {
                this.ended = true;
                this.address = (this.regs[7] & 0xfffe) * 4;
                if (!(this.header & 0x200) && noise === undefined) this.silence();
            } else this.address = (this.address + 8) & 0x3ffff;
        }
        return output;
    }
}
