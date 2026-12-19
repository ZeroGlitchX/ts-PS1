// All coordinates here are in VRAM pixels. Display conversion happens in scanout.
const dither = [-4, 0, -3, 1, 2, -2, 3, -1, -3, 1, -4, 0, 3, -1, 2, -2];
const signed11 = (n: number) => n << 21 >> 21;
const index = (x: number, y: number) => ((y & 511) << 10) | (x & 1023);
const clamp5 = (n: number) => Math.max(0, Math.min(31, n));
const rgb = (r: number, g: number, b: number) => r | (g << 5) | (b << 10);

function blend(back: number, front: number, mode: number) {
    switch (mode) {
        case 0: return (back + front) >>> 1;
        case 1: return Math.min(31, back + front);
        case 2: return Math.max(0, back - front);
        default: return Math.min(31, back + (front >>> 2));
    }
}

class Vertex {
    x = 0;
    y = 0;
    r = 0;
    g = 0;
    b = 0;
    u = 0;
    v = 0;
}

function edge(a: Vertex, b: Vertex, x: number, y: number) {
    return (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
}

// Exactly one triangle owns a shared edge, even with blending enabled.
function minimum(a: Vertex, b: Vertex) {
    return a.y > b.y || (a.y === b.y && a.x < b.x) ? 0 : 1;
}

export class Rasterizer {
    readonly vram = new Uint16Array(1024 * 512);
    mode = 0;
    window = 0;
    start = 0;
    end = 0;
    offset = 0;
    mask = 0;
    skipParity = -1;
    private clut = 0;
    private readonly vertices = [new Vertex(), new Vertex(), new Vertex(), new Vertex()];
    private readonly row = new Uint16Array(1024);

    private get left() { return this.start & 1023; }
    private get top() { return this.start >>> 10; }
    private get right() { return this.end & 1023; }
    private get bottom() { return this.end >>> 10; }

    setting(command: number, word: number) {
        switch (command) {
            case 0xe1: this.mode = word & 0x37ff; break;
            case 0xe2: this.window = word & 0xfffff; break;
            case 0xe3: this.start = word & 0x7ffff; break;
            case 0xe4: this.end = word & 0x7ffff; break;
            case 0xe5: this.offset = word & 0x3fffff; break;
            case 0xe6: this.mask = word & 3; break;
        }
    }

    store(at: number, pixel: number) {
        if ((this.mask & 2) && (this.vram[at] & 0x8000)) return;
        this.vram[at] = pixel | ((this.mask & 1) << 15);
    }

    fill(color: number, xy: number, size: number) {
        const x = xy & 0x3f0, y = (xy >>> 16) & 511;
        const width = ((size & 1023) + 15) & ~15, height = (size >>> 16) & 511;
        const pixel = rgb((color >>> 3) & 31, (color >>> 11) & 31, (color >>> 19) & 31);
        // Fast fill ignores drawing bounds and both mask controls.
        for (let j = 0; j < height; j++) {
            if (((y + j) & 1) === this.skipParity) continue;
            const base = index(0, y + j);
            this.vram.fill(pixel, base + x, base + Math.min(1024, x + width));
            if (x + width > 1024) this.vram.fill(pixel, base, base + x + width - 1024);
        }
    }

    copy(src: number, dst: number, width: number, height: number) {
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) this.row[x] = this.vram[index(src + x, (src >>> 16) + y)];
            for (let x = 0; x < width; x++) this.store(index(dst + x, (dst >>> 16) + y), this.row[x]);
        }
    }

    private vertex(n: number, xy: number, color: number, uv = 0) {
        const v = this.vertices[n];
        v.x = signed11(xy + signed11(this.offset));
        v.y = signed11((xy >>> 16) + signed11(this.offset >>> 11));
        v.r = color & 255;
        v.g = (color >>> 8) & 255;
        v.b = (color >>> 16) & 255;
        v.u = uv & 255;
        v.v = (uv >>> 8) & 255;
        return v;
    }

    private texture(u: number, v: number) {
        const mx = (this.window & 31) << 3, my = ((this.window >>> 5) & 31) << 3;
        u = (u & 255 & ~mx) | ((this.window >>> 7) & mx);
        v = (v & 255 & ~my) | ((this.window >>> 12) & my);
        const page = (this.mode & 15) << 6, y = ((this.mode & 16) << 4) + v;
        const depth = (this.mode >>> 7) & 3;
        if (depth >= 2) return this.vram[index(page + u, y)];
        const shift = 2 - depth;
        const packed = this.vram[index(page + (u >>> shift), y)];
        const entry = depth ? (packed >>> ((u & 1) * 8)) & 255 : (packed >>> ((u & 3) * 4)) & 15;
        return this.vram[index((this.clut << 4) + entry, this.clut >>> 6)];
    }

    private pixel(cmd: number, x: number, y: number, r: number, g: number, b: number,
        u: number, v: number, dithered: boolean) {
        const at = y * 1024 + x, back = this.vram[at];
        if ((this.mask & 2) && (back & 0x8000)) return;
        const bias = dithered ? dither[(y & 3) * 4 + (x & 3)] : 0;
        let flag = 0;
        if (cmd & 4) {
            const texel = this.texture(u, v);
            if (!texel) return;
            flag = texel & 0x8000;
            if (cmd & 1) {
                r = texel & 31;
                g = (texel >>> 5) & 31;
                b = (texel >>> 10) & 31;
            } else {
                r = clamp5((((texel & 31) * r >> 4) + bias) >> 3);
                g = clamp5(((((texel >>> 5) & 31) * g >> 4) + bias) >> 3);
                b = clamp5(((((texel >>> 10) & 31) * b >> 4) + bias) >> 3);
            }
        } else {
            r = clamp5((r + bias) >> 3);
            g = clamp5((g + bias) >> 3);
            b = clamp5((b + bias) >> 3);
        }
        if ((cmd & 2) && (!(cmd & 4) || flag)) {
            const mode = (this.mode >>> 5) & 3;
            r = blend(back & 31, r, mode);
            g = blend((back >>> 5) & 31, g, mode);
            b = blend((back >>> 10) & 31, b, mode);
        }
        this.vram[at] = rgb(r, g, b) | flag | ((this.mask & 1) << 15);
    }

    rectangle(cmd: number, words: Uint32Array) {
        const uv = cmd & 4 ? words[2] : 0;
        const p = this.vertex(0, words[1], words[0], uv);
        this.clut = uv >>> 16;
        const kind = (cmd >>> 3) & 3, size = words[cmd & 4 ? 3 : 2];
        const fixed = kind === 1 ? 1 : kind === 2 ? 8 : 16;
        const width = kind ? fixed : size & 1023, height = kind ? fixed : (size >>> 16) & 511;
        const right = Math.min(this.right + 1, p.x + width), bottom = Math.min(this.bottom + 1, p.y + height);
        const du = this.mode & 0x1000 ? -1 : 1, dv = this.mode & 0x2000 ? -1 : 1;
        for (let y = Math.max(this.top, p.y); y < bottom; y++) {
            if ((y & 1) === this.skipParity) continue;
            for (let x = Math.max(this.left, p.x); x < right; x++) {
                this.pixel(cmd, x, y, p.r, p.g, p.b, p.u + du * (x - p.x), p.v + dv * (y - p.y), false);
            }
        }
    }

    line(cmd: number, words: Uint32Array) {
        const a = this.vertex(0, words[1], words[0]);
        const b = this.vertex(1, words[cmd & 16 ? 3 : 2], cmd & 16 ? words[2] : words[0]);
        const dx = b.x - a.x, dy = b.y - a.y;
        if (Math.abs(dx) > 1023 || Math.abs(dy) > 511) return;
        const steps = Math.max(Math.abs(dx), Math.abs(dy));
        for (let i = 0; i <= steps; i++) {
            const t = steps ? i / steps : 0;
            const x = a.x + Math.round(dx * t), y = a.y + Math.round(dy * t);
            if (x < this.left || x > this.right || y < this.top || y > this.bottom || (y & 1) === this.skipParity) continue;
            this.pixel(cmd & 2, x, y, Math.round(a.r + (b.r - a.r) * t), Math.round(a.g + (b.g - a.g) * t),
                Math.round(a.b + (b.b - a.b) * t), 0, 0, !!(this.mode & 512));
        }
    }

    polygon(cmd: number, words: Uint32Array) {
        let pos = 1, color = words[0];
        for (let n = 0; n < (cmd & 8 ? 4 : 3); n++) {
            if (n && (cmd & 16)) color = words[pos++];
            const xy = words[pos++], uv = cmd & 4 ? words[pos++] : 0;
            if (n === 0) this.clut = uv >>> 16;
            if (n === 1 && (cmd & 4)) this.mode = (this.mode & ~511) | ((uv >>> 16) & 511);
            this.vertex(n, xy, color, uv);
        }
        const [a, b, c, d] = this.vertices;
        this.triangle(cmd, a, b, c);
        if (cmd & 8) this.triangle(cmd, b, c, d);
    }

    private triangle(cmd: number, a: Vertex, b: Vertex, c: Vertex) {
        let area = edge(a, b, c.x, c.y);
        if (!area) return;
        if (area < 0) { [b, c] = [c, b]; area = -area; }
        const x0 = Math.min(a.x, b.x, c.x), x1 = Math.max(a.x, b.x, c.x);
        const y0 = Math.min(a.y, b.y, c.y), y1 = Math.max(a.y, b.y, c.y);
        if (x1 - x0 > 1023 || y1 - y0 > 511) return;
        const left = Math.max(x0, this.left), right = Math.min(x1, this.right + 1);
        const top = Math.max(y0, this.top), bottom = Math.min(y1, this.bottom + 1);
        if (left >= right || top >= bottom) return;
        const ma = minimum(b, c), mb = minimum(c, a), mc = minimum(a, b);
        const da = b.y - c.y, db = c.y - a.y, dc = a.y - b.y;
        const shade = !!(cmd & 16), texture = !!(cmd & 4);
        const bias = !!(this.mode & 512) && (shade || (texture && !(cmd & 1)));
        // Dithering still follows the original command on a constant-color face.
        const varying = shade && !(texture && (cmd & 1)) &&
            (a.r !== b.r || a.r !== c.r || a.g !== b.g || a.g !== c.g || a.b !== b.b || a.b !== c.b);
        // The reference computes floor((sum + floor(area/2)) / area).
        // Adding half a unit to the integer numerator cannot change the floor.
        // With area < 2^20, the quotient stays at least 2^-21 from an integer,
        // well beyond the rounding error of multiplying by the reciprocal.
        const rounding = (area >>> 1) + 0.5, scale = 1 / area;
        // Constant modulation, no window or destination test, opaque or additive.
        // A 4-bit page is 64 words wide and its palette is 16 words wide.
        // Both are aligned to their width, so neither can cross a VRAM row.
        const semi = !!(cmd & 2);
        const indexed4 = texture && !(cmd & 1) && !varying && !this.window && !(this.mask & 2) &&
            !(this.mode & 0x180) && (!semi || (this.mode & 0x60) === 0x20);
        const page = ((this.mode & 15) << 6) | ((this.mode & 16) << 14);
        const palette = (this.clut & 0x7fff) << 4;
        const forceMask = (this.mask & 1) << 15;
        // Only integer differences accumulate across a row, even for decreasing UV.
        const dRed = varying ? a.r * da + b.r * db + c.r * dc : 0;
        const dGreen = varying ? a.g * da + b.g * db + c.g * dc : 0;
        const dBlue = varying ? a.b * da + b.b * db + c.b * dc : 0;
        const du = texture ? a.u * da + b.u * db + c.u * dc : 0;
        const dv = texture ? a.v * da + b.v * db + c.v * dc : 0;

        for (let y = top; y < bottom; y++) {
            if ((y & 1) === this.skipParity) continue;
            // On this row each edge requires weight + x * delta >= minimum.
            // Intersect the three integer intervals before shading any pixels.
            const wa0 = edge(b, c, 0, y), wb0 = edge(c, a, 0, y), wc0 = area - wa0 - wb0;
            let first = left, last = right - 1;
            if (da > 0) first = Math.max(first, Math.ceil((ma - wa0) / da));
            else if (da < 0) last = Math.min(last, Math.floor((ma - wa0) / da));
            else if (wa0 < ma) continue;
            if (db > 0) first = Math.max(first, Math.ceil((mb - wb0) / db));
            else if (db < 0) last = Math.min(last, Math.floor((mb - wb0) / db));
            else if (wb0 < mb) continue;
            if (dc > 0) first = Math.max(first, Math.ceil((mc - wc0) / dc));
            else if (dc < 0) last = Math.min(last, Math.floor((mc - wc0) / dc));
            else if (wc0 < mc) continue;
            if (first > last) continue;
            const wa = wa0 + da * first, wb = wb0 + db * first, wc = area - wa - wb;
            let red = varying ? a.r * wa + b.r * wb + c.r * wc + rounding : 0;
            let green = varying ? a.g * wa + b.g * wb + c.g * wc + rounding : 0;
            let blue = varying ? a.b * wa + b.b * wb + c.b * wc + rounding : 0;
            let u = texture ? a.u * wa + b.u * wb + c.u * wc + rounding : 0;
            let v = texture ? a.v * wa + b.v * wb + c.v * wc + rounding : 0;
            if (indexed4) {
                // Read both words live. Earlier pixels can change the texture or palette.
                for (let x = first; x <= last; x++, u += du, v += dv) {
                    const tx = Math.floor(u * scale), ty = Math.floor(v * scale);
                    const packed = this.vram[page + (ty << 10) + (tx >>> 2)];
                    const texel = this.vram[palette + ((packed >>> ((tx & 3) << 2)) & 15)];
                    if (!texel) continue;
                    const at = (y << 10) + x, flag = texel & 0x8000;
                    // (product >> 4) + bias, then >> 3, with one signed shift.
                    const d = bias ? dither[(y & 3) * 4 + (x & 3)] << 4 : 0;
                    let r = clamp5(((texel & 31) * a.r + d) >> 7);
                    let g = clamp5((((texel >>> 5) & 31) * a.g + d) >> 7);
                    let b = clamp5((((texel >>> 10) & 31) * a.b + d) >> 7);
                    if (semi && flag) {
                        const back = this.vram[at];
                        r = Math.min(31, r + (back & 31));
                        g = Math.min(31, g + ((back >>> 5) & 31));
                        b = Math.min(31, b + ((back >>> 10) & 31));
                    }
                    this.vram[at] = rgb(r, g, b) | flag | forceMask;
                }
                continue;
            }
            for (let x = first; x <= last; x++) {
                this.pixel(cmd, x, y,
                    varying ? Math.floor(red * scale) : a.r,
                    varying ? Math.floor(green * scale) : a.g,
                    varying ? Math.floor(blue * scale) : a.b,
                    texture ? Math.floor(u * scale) : 0,
                    texture ? Math.floor(v * scale) : 0, bias);
                red += dRed;
                green += dGreen;
                blue += dBlue;
                u += du;
                v += dv;
            }
        }
    }
}
