// COP2 registers are addressed as two banks of 32 words. All intermediate
// products (including the 44-bit accumulators) fit exactly in a JS number.
const signed = (n: number) => n << 16 >> 16;
const limit = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));
const errorBits = 0x7f87e000;
const reciprocal = Uint16Array.from({ length: 257 }, (_, i) =>
    Math.max(257, Math.floor((0x40000 / (i + 256) + 1) / 2)));

export function gteClocks(word: number) {
    switch (word & 63) {
        case 0x01: return 15; // RTPS
        case 0x06: case 0x10: case 0x11: case 0x12: case 0x29: return 8;
        case 0x0c: case 0x2e: return 6;
        case 0x13: return 19;
        case 0x14: return 13;
        case 0x16: return 44;
        case 0x1b: case 0x2a: return 17;
        case 0x1c: return 11;
        case 0x1e: return 14;
        case 0x20: return 30;
        case 0x28: case 0x2d: case 0x3d: case 0x3e: return 5;
        case 0x30: return 23; // RTPT
        case 0x3f: return 39;
        default: return 0;
    }
}

export class Gte {
    private readonly data = new Int32Array(32);
    private readonly control = new Int32Array(32);
    private flags = 0;
    private scale = 1;
    private minimum = 0;

    reset() {
        this.data.fill(0);
        this.control.fill(0);
    }

    readControl(n: number) { return this.control[n] >>> 0; }

    writeControl(n: number, value: number) {
        switch (n) {
            // H reads back sign extended, but projection uses its low 16 bits.
            case 4: case 12: case 20: case 26: case 27: case 29: case 30:
                value = signed(value);
                break;
            case 31:
                value &= 0x7ffff000;
                if (value & errorBits) value |= 0x80000000;
                break;
        }
        this.control[n] = value;
    }

    read(n: number) {
        const d = this.data;
        if (n === 15) return d[14] >>> 0;
        if (n === 28 || n === 29) {
            return limit(d[9] >> 7, 0, 31) | (limit(d[10] >> 7, 0, 31) << 5) | (limit(d[11] >> 7, 0, 31) << 10);
        }
        return d[n] >>> 0;
    }

    write(n: number, value: number) {
        const d = this.data;
        switch (n) {
            case 1: case 3: case 5: case 8: case 9: case 10: case 11:
                d[n] = signed(value); break;
            case 7: case 16: case 17: case 18: case 19:
                d[n] = value & 0xffff; break;
            case 15:
                d[12] = d[13]; d[13] = d[14]; d[14] = value;
                break;
            case 28:
                for (let i = 0; i < 3; i++) d[9 + i] = ((value >>> (i * 5)) & 31) << 7;
                break;
            case 29: case 31: break;
            case 30:
                d[30] = value;
                d[31] = Math.clz32(d[30] < 0 ? ~value : value);
                break;
            default: d[n] = value;
        }
    }

    private clamp(value: number, low: number, high: number, flag: number) {
        if (value >= low && value <= high) return value;
        this.flags |= 1 << flag;
        return value < low ? low : high;
    }

    private mac0(value: number) {
        if (value > 0x7fffffff) this.flags |= 1 << 16;
        if (value < -0x80000000) this.flags |= 1 << 15;
        this.data[24] = value;
        return value;
    }

    // Overflow is checked after each matrix addition, before cancellation
    // by later terms. Only the final shifted result is narrowed to 32 bits.
    private accumulate(i: number, value: number) {
        if (value >= 2 ** 43) {
            this.flags |= 1 << (31 - i);
            return value - 2 ** 44;
        }
        if (value < -(2 ** 43)) {
            this.flags |= 1 << (28 - i);
            return value + 2 ** 44;
        }
        return value;
    }

    private result(i: number, value: number, projection = false) {
        const mac = Math.floor(value / this.scale) | 0;
        this.data[24 + i] = mac;
        if (projection && i === 3) {
            // RTPS tests IR3 saturation at shift 12 with LM off, even if
            // the actual register is written with a different shift or limit.
            this.clamp(Math.floor(value / 4096), -32768, 32767, 22);
            this.data[11] = limit(mac, this.minimum, 32767);
        } else this.data[8 + i] = this.clamp(mac, this.minimum, 32767, 25 - i);
    }

    private coefficient(matrix: number, index: number) {
        if (matrix === 3) {
            // Reserved MVMVA selection is wired to these other registers.
            const red = (this.data[6] & 255) * 16;
            if (index < 3) return index === 2 ? this.data[8] : index ? red : -red;
            return signed(this.control[index < 6 ? 1 : 2]);
        }
        const pair = this.control[matrix * 8 + (index >> 1)];
        return index & 1 ? pair >> 16 : signed(pair);
    }

    private transform(matrix: number, vector: number, translation: number, projection = false) {
        const d = this.data, pair = d[2 * vector];
        const x = vector === 3 ? d[9] : signed(pair);
        const y = vector === 3 ? d[10] : pair >> 16;
        const z = vector === 3 ? d[11] : d[2 * vector + 1];
        let sum = 0;
        for (let i = 1; i <= 3; i++) {
            const k = (i - 1) * 3;
            const base = translation === 3 ? 0 : this.control[translation * 8 + 4 + i] * 4096;
            sum = this.accumulate(i, base + x * this.coefficient(matrix, k));
            if (translation === 2) {
                // MVMVA with far color tests the first term but drops it.
                this.clamp(Math.floor(sum / this.scale) | 0, -32768, 32767, 25 - i);
                sum = 0;
            }
            sum = this.accumulate(i, sum + y * this.coefficient(matrix, k + 1));
            sum = this.accumulate(i, sum + z * this.coefficient(matrix, k + 2));
            this.result(i, sum, projection);
        }
        return sum;
    }

    private divide(h: number, depth: number) {
        if (h >= depth * 2) {
            this.flags |= 1 << 17;
            return 0x1ffff;
        }
        // Unsigned Newton-Raphson approximation. A final rounding clamp
        // alone does not set the divide-overflow flag.
        const shift = Math.clz32(depth) - 16;
        const d = depth << shift;
        const u = reciprocal[(d - 0x7fc0) >>> 7];
        const correction = (0x2000080 - d * u) >>> 8;
        const factor = (128 + correction * u) >>> 8;
        return Math.min(0x1ffff, Math.floor(((h << shift) * factor + 32768) / 65536));
    }

    private project(vector: number, last: boolean) {
        const d = this.data, c = this.control;
        const z = this.transform(0, vector, 0, true);
        d[16] = d[17]; d[17] = d[18]; d[18] = d[19];
        d[19] = this.clamp(Math.floor(z / 4096), 0, 65535, 18);
        const q = this.divide(c[26] & 65535, d[19]);
        const x = this.clamp(Math.floor(this.mac0(q * d[9] + c[24]) / 65536), -1024, 1023, 14);
        const y = this.clamp(Math.floor(this.mac0(q * d[10] + c[25]) / 65536), -1024, 1023, 13);
        this.write(15, (y << 16) | (x & 65535));
        if (last) d[8] = this.clamp(Math.floor(this.mac0(q * c[27] + c[28]) / 4096), 0, 4096, 12);
    }

    private pushColor() {
        const d = this.data;
        let rgb = d[6] & 0xff000000;
        for (let i = 0; i < 3; i++) rgb |= this.clamp(d[25 + i] >> 4, 0, 255, 21 - i) << (8 * i);
        d[20] = d[21]; d[21] = d[22]; d[22] = rgb;
    }

    private color(fn: number, vector: number) {
        const d = this.data;
        if (fn === 0x13 || fn === 0x16 || fn === 0x1b || fn === 0x1e || fn === 0x20 || fn === 0x3f) {
            this.transform(1, vector, 3);
        }
        if (fn !== 0x10 && fn !== 0x11 && fn !== 0x29 && fn !== 0x2a) this.transform(2, 3, 1);
        if (fn !== 0x1e && fn !== 0x20) {
            const source = fn === 0x2a ? d[20] : d[6];
            for (let i = 1; i <= 3; i++) {
                const channel = (source >>> (8 * (i - 1))) & 255;
                let sum = fn === 0x10 || fn === 0x2a ? channel * 65536 :
                    fn === 0x11 ? d[8 + i] * 4096 : channel * d[8 + i] * 16;
                if (fn !== 0x1b && fn !== 0x1c && fn !== 0x3f) {
                    const delta = this.accumulate(i, this.control[20 + i] * 4096 - sum);
                    const difference = this.clamp(Math.floor(delta / this.scale) | 0, -32768, 32767, 25 - i);
                    sum += difference * d[8];
                }
                this.result(i, this.accumulate(i, sum));
            }
        }
        this.pushColor();
    }

    command(word: number) {
        const fn = word & 63, d = this.data, c = this.control;
        this.flags = 0;
        this.scale = word & 0x80000 ? 4096 : 1;
        this.minimum = word & 0x400 ? 0 : -32768;
        switch (fn) {
            case 0x01: this.project(0, true); break;
            case 0x30:
                this.project(0, false); this.project(1, false); this.project(2, true);
                break;
            case 0x06: {
                const x = signed(d[12]), y = signed(d[13]), z = signed(d[14]);
                this.mac0(x * ((d[13] >> 16) - (d[14] >> 16)) +
                    y * ((d[14] >> 16) - (d[12] >> 16)) + z * ((d[12] >> 16) - (d[13] >> 16)));
                break;
            }
            case 0x2d: case 0x2e: {
                const four = fn === 0x2e;
                const total = this.mac0(c[four ? 30 : 29] * (d[17] + d[18] + d[19] + (four ? d[16] : 0)));
                d[7] = this.clamp(Math.floor(total / 4096), 0, 65535, 18);
                break;
            }
            case 0x12: this.transform((word >>> 17) & 3, (word >>> 15) & 3, (word >>> 13) & 3); break;
            case 0x0c: {
                const x = d[9], y = d[10], z = d[11];
                const a = signed(c[0]), b = signed(c[2]), e = signed(c[4]);
                this.result(1, b * z - e * y);
                this.result(2, e * x - a * z);
                this.result(3, a * y - b * x);
                break;
            }
            case 0x28:
                for (let i = 1; i <= 3; i++) this.result(i, d[8 + i] ** 2);
                break;
            case 0x3d: case 0x3e:
                for (let i = 1; i <= 3; i++) {
                    const base = fn === 0x3e ? d[24 + i] * this.scale : 0;
                    this.result(i, this.accumulate(i, base + d[8] * d[8 + i]));
                }
                this.pushColor();
                break;
            case 0x16: case 0x20: case 0x2a: case 0x3f:
                for (let i = 0; i < 3; i++) this.color(fn, i);
                break;
            case 0x10: case 0x11: case 0x13: case 0x14: case 0x1b: case 0x1c: case 0x1e: case 0x29:
                this.color(fn, 0);
                break;
            default: return false;
        }
        this.writeControl(31, this.flags);
        return true;
    }
}
