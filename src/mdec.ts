// MDEC0 is a word port. Decode consumes halfwords, so a FIFO word can
// straddle two blocks or even two macroblocks. Keep the high half queued.
const order = Uint8Array.of(
     0, 1, 8,16, 9, 2, 3,10,17,24,32,25,18,11, 4, 5,
    12,19,26,33,40,48,41,34,27,20,13, 6, 7,14,21,28,
    35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,
    58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63);
const clamp = (n: number) => Math.max(-128, Math.min(127, n));
const blockClocks = 448; // Provisional decode latency per 8×8 block.

export class Mdec {
    next = Infinity;
    private readonly quant = new Uint8Array(128);
    private readonly scale = new Int16Array(64);
    private readonly coefficients = new Int16Array(64);
    private readonly temp = new Int16Array(64);
    private readonly blocks = Array.from({ length: 6 }, () => new Int16Array(64));
    private readonly input = new Uint16Array(64);
    private readonly output = new Uint32Array(192);
    private head = 0;
    private count = 0;
    private cursor = 0;
    private words = 0;
    private enables = 0;
    private format = 0;
    private command = 0;
    private remaining = 0;
    private counter = 0;
    private position = 0;
    private block = 0;
    private k = -1;
    private factor = 0;

    private get depth() { return this.format >>> 2; }
    private get busy() { return this.command !== 0 || this.words !== 0; }
    get inputReady() { return !!(this.enables & 2) && this.count <= 62 && (!this.busy || this.remaining > 0); }
    get outputReady() { return !!(this.enables & 1) && !!this.words; }

    get status() {
        const block = this.depth < 2 ? 4 : this.words ?
            Math.floor(this.cursor / (this.depth === 2 ? 48 : 32)) : (this.block + 4) % 6;
        return ((+!this.words << 31) | (+(this.count > 62 || (this.busy && !this.remaining)) << 30) |
            (+this.busy << 29) | (+this.inputReady << 28) | (+this.outputReady << 27) |
            (this.format << 23) | (block << 16) | this.counter) >>> 0;
    }

    control(value: number) {
        this.enables = (value >>> 29) & 3;
        if (!(value >>> 31)) return;
        this.next = Infinity;
        this.head = this.count = this.cursor = this.words = this.format = this.command = 0;
        this.remaining = this.counter = this.position = this.block = 0;
        this.k = -1;
    }

    write(value: number, now: number) {
        if (!this.busy) {
            this.format = (value >>> 25) & 15;
            this.counter = value & 65535;
            const cmd = value >>> 29;
            if (!cmd || cmd > 3) return;
            this.remaining = cmd === 1 ? this.counter : cmd === 2 && !(value & 1) ? 16 : 32;
            this.counter = (this.remaining - 1) & 65535;
            if (this.remaining) this.command = cmd;
            this.position = 0;
            return;
        }
        if (!this.remaining || this.count > 62) throw new Error("MDEC input FIFO full");
        this.counter = (--this.remaining - 1) & 65535;
        if (this.command === 1) {
            this.input[(this.head + this.count++) & 63] = value;
            this.input[(this.head + this.count++) & 63] = value >>> 16;
            this.pump(now);
        } else {
            if (this.command === 2) {
                for (let i = 0; i < 32; i += 8) this.quant[this.position++] = value >>> i;
            } else {
                this.scale[this.position++] = (value << 16) >> 19;
                this.scale[this.position++] = value >> 19;
            }
            if (!this.remaining) this.command = 0;
        }
    }

    private pump(now: number) {
        if (this.next !== Infinity || this.words) return;
        while (this.count) {
            const code = this.input[this.head];
            this.head = (this.head + 1) & 63;
            this.count--;
            if (this.k < 0) {
                if (code === 0xfe00) continue;
                this.coefficients.fill(0);
                this.factor = code >>> 10;
                this.k = 0;
            } else this.k += 1 + (code >>> 10);
            if (this.k >= 64) {
                this.k = -1;
                this.next = now + blockClocks;
                return;
            }
            const level = (code << 22) >> 22;
            const q = this.quant[this.k + (this.depth >= 2 && this.block < 2 ? 64 : 0)];
            const value = !this.factor ? level * 2 : !this.k ? level * q :
                (level * q * this.factor + 4) >> 3;
            this.coefficients[this.factor ? order[this.k] : this.k] = Math.max(-1024, Math.min(1023, value));
        }
        if (!this.remaining) {
            this.command = this.block = 0;
            this.k = -1;
        }
    }

    private pass(src: Int16Array, dst: Int16Array) {
        for (let y = 0; y < 8; y++) {
            for (let x = 0; x < 8; x++) {
                let sum = 0;
                for (let k = 0; k < 64; k += 8) sum += src[y + k] * this.scale[x + k];
                dst[y * 8 + x] = (sum + 4095) >> 13;
            }
        }
    }

    advance(now: number) {
        this.next = Infinity;
        this.pass(this.coefficients, this.temp);
        this.pass(this.temp, this.blocks[this.block]);
        if (++this.block === (this.depth < 2 ? 1 : 6)) {
            this.block = this.cursor = 0;
            this.pack();
        } else this.pump(now);
    }

    private pack() {
        const depth = this.depth, bias = this.format & 2 ? 0 : 128;
        const convert = (v: number) => (clamp(v) + bias) & 255;
        const out = this.output;
        out.fill(0);
        let bits = 0;
        const put = (value: number, width: number) => {
            out[bits >>> 5] |= value << (bits & 31);
            bits += width;
        };
        const [cr, cb] = this.blocks;
        for (let i = 0; i < (depth < 2 ? 64 : 256); i++) {
            const x = i & 15, y = i >>> 4;
            if (depth < 2) {
                const mono = convert((cr[i] << 23) >> 23);
                if (depth) put(mono, 8);
                else put(mono >>> 4, 4);
                continue;
            }
            const index = (x >> 1) + (y >> 1) * 8;
            const u = cb[index], v = cr[index];
            const luma = this.blocks[2 + (x >> 3) + 2 * (y >> 3)][(x & 7) + 8 * (y & 7)];
            const r = convert(luma + ((359 * v + 128) >> 8));
            const g = convert(luma + ((-88 * u - 183 * v + 128) >> 8));
            const b = convert(luma + ((454 * u + 128) >> 8));
            if (depth === 3) put((r >> 3) | ((g >> 3) << 5) | ((b >> 3) << 10) | ((this.format & 1) << 15), 16);
            else { put(r, 8); put(g, 8); put(b, 8); }
        }
        this.words = bits >>> 5;
    }

    read(now: number, dma = false) {
        if (!this.words) return 0xffffffff;
        let offset = this.cursor++;
        // DMA1 assembles raster rows. CPU reads return Y1, Y2, Y3, Y4.
        if (!dma && this.depth >= 2) {
            const row = this.depth === 2 ? 6 : 4;
            const block = Math.floor(offset / (row * 8));
            offset = (block >> 1) * row * 16 + (block & 1) * row +
                (Math.floor(offset / row) & 7) * row * 2 + offset % row;
        }
        const value = this.output[offset];
        if (!--this.words) this.pump(now);
        return value;
    }
}
