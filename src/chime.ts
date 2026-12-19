import { Spu, sampleClocks, sampleRate, spuBase } from "./spu.js";

// Self-contained original sound check. A single 28-sample ADPCM cycle
// supplies three notes. The SPU handles pitch, interpolation, pan and decay.
export function chime() {
    const spu = new Spu();
    const frames = new Int16Array(2 * sampleRate * 3 / 4);
    let now = 0;
    function set(reg: number, value: number) {
        const shift = (reg & 2) * 8;
        spu.write(spuBase + (reg & ~3), value << shift, 65535 << shift, now);
    }
    set(0x1ac, 4);
    set(0x1a6, 0x200);
    set(0x1a8, 0x700);
    for (let i = 0; i < 28; i += 4) {
        let word = 0;
        for (let j = 0; j < 4; j++) {
            const point = Math.round(7 * Math.sin((i + j) * Math.PI / 14));
            word |= (point & 15) << (j * 4);
        }
        set(0x1a8, word);
    }
    set(0x1aa, 0xc010);
    while (spu.ram.next !== Infinity) spu.advance(now = spu.next);
    set(0x1aa, 0xc000);
    set(0x180, 0x1400);
    set(0x182, 0x1400);
    const levels = [0x3fff, 0x2d41, 0x0ef0];
    for (const [n, hz] of [523.25, 659.25, 783.99].entries()) {
        const offset = n * 16;
        set(offset, levels[n]);
        set(offset + 2, levels[2 - n]);
        set(offset + 4, Math.round(4096 * 28 * hz / sampleRate));
        set(offset + 6, 0x200);
        set(offset + 8, 0x1caf);
        set(offset + 10, 0xcc29);
    }
    spu.output = (clock, l, r) => {
        const at = 2 * (clock / sampleClocks - 1);
        frames[at] = l;
        frames[at + 1] = r;
    };
    const gap = 6615;
    for (let n = 0; n < frames.length / 2; n++) {
        if (n < gap * 3 && n % gap === 0) set(0x188, 1 << (n / gap));
        const release = n - 9500;
        if (release >= 0 && release < gap * 3 && release % gap === 0) set(0x18c, 1 << (release / gap));
        spu.advance(now = spu.next);
    }
    return { clock: sampleClocks, frames };
}
