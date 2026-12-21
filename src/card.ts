export const cardSize = 128 * 1024;
const frame = 128;

export function xor(bytes: Uint8Array) {
    let value = 0;
    for (const byte of bytes) value ^= byte;
    return value;
}

export function blankCard() {
    const bytes = new Uint8Array(cardSize);
    bytes[0] = 0x4d;
    bytes[1] = 0x43;
    bytes[127] = bytes[0] ^ bytes[1];
    for (let i = 1; i <= 35; i++) {
        const at = i * frame;
        if (i <= 15) bytes[at] = bytes[at + 127] = 0xa0;
        else bytes.fill(255, at, at + 4);
        bytes[at + 8] = bytes[at + 9] = 255;
    }
    bytes.copyWithin(63 * frame, 0, frame);
    return bytes;
}

// Links are zero based, directory frames are one based. Deleted entries
// can still point at blocks reused by a later save. Only live chains own data.
export function checkCard(bytes: Uint8Array) {
    if (!(bytes instanceof Uint8Array) || bytes.length !== cardSize) {
        throw new Error("Choose a raw 131,072-byte .mcr card.");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    if (bytes[0] !== 0x4d || bytes[1] !== 0x43 || xor(bytes.subarray(0, frame))) {
        throw new Error("Invalid memory card header or checksum.");
    }
    const states: number[] = [], links: number[] = [];
    for (let n = 1; n <= 15; n++) {
        const at = n * frame;
        if (xor(bytes.subarray(at, at + frame))) throw new Error(`Bad directory checksum in block ${n}.`);
        const state = view.getUint32(at, true);
        const link = view.getUint16(at + 8, true);
        if (![0x51, 0x52, 0x53, 0xa0, 0xa1, 0xa2, 0xa3].includes(state) ||
            (link !== 65535 && (link >= 15 || state === 0xa0))) throw new Error(`Invalid directory block ${n}.`);
        states.push(state);
        links.push(link);
    }
    const used = new Set<number>();
    for (let head = 0; head < 15; head++) {
        if (states[head] !== 0x51) continue;
        const count = view.getUint32((head + 1) * frame + 4, true) / 8192;
        if (!Number.isInteger(count) || count < 1 || count > 15) throw new Error("Invalid card file size.");
        let block = head;
        for (let i = 0; i < count; i++) {
            const end = i + 1 === count;
            if (used.has(block) || states[block] !== (i === 0 ? 0x51 : end ? 0x53 : 0x52) ||
                (links[block] === 65535) !== end) throw new Error("Invalid or overlapping card block chain.");
            used.add(block);
            block = links[block];
        }
    }
    if (states.some((s, i) => s < 0xa0 && !used.has(i))) throw new Error("Orphaned card block.");
    return used.size;
}

// The mounted image and its durable writer belong to the host. Only the
// serial state (including an unfinished frame) travels in a snapshot.
export class MemoryCard {
    #image: Uint8Array = blankCard();
    #changed?: (offset: number) => void;
    private flag = 8;
    private position = 0;
    private command = 0;
    private sector = 0;
    private previous = 0;
    private checksum = 0;
    private readonly staging = new Uint8Array(frame);

    get image(): Uint8Array { return this.#image; }
    shareMedia(source: MemoryCard) { this.mount(source.#image, source.#changed); }
    get more() { return this.position > 0; }
    get delay() { return this.command === 0x52 && this.position === 7 ? 31000 : 0; }

    mount(image: Uint8Array, changed?: (offset: number) => void) {
        if (image.length !== cardSize) throw new Error("Wrong card size.");
        this.deselect();
        this.#image = image;
        this.#changed = changed;
        this.flag = 8;
    }

    deselect() { this.position = 0; }

    private end(value: number) {
        this.deselect();
        return value;
    }

    exchange(byte: number): number {
        const i = this.position++;
        const echo = this.previous;
        this.previous = byte;
        if (i === 0) return byte === 0x81 ? 255 : this.end(255);
        if (i === 1) {
            this.command = byte;
            return byte === 0x52 || byte === 0x57 || byte === 0x53 ? this.flag : this.end(this.flag);
        }
        if (i === 2) return 0x5a;
        if (i === 3) return 0x5d;
        if (this.command === 0x53) return i === 9 ? this.end(128) : [0x5c, 0x5d, 4, 0, 0][i - 4];
        if (i === 4) {
            this.sector = byte << 8;
            this.checksum = byte;
            return 0;
        }
        if (i === 5) {
            this.sector |= byte;
            this.checksum ^= byte;
            return echo;
        }
        const at = this.sector * frame;
        if (this.command === 0x52) {
            if (i === 6) return 0x5c;
            if (i === 7) return 0x5d;
            if (at >= cardSize) return i === 8 ? 255 : this.end(255);
            if (i === 8) return this.sector >>> 8;
            if (i === 9) return this.sector & 255;
            if (i === 138) return this.checksum;
            if (i === 139) return this.end(0x47);
            const data = this.#image[at + i - 10];
            this.checksum ^= data;
            return data;
        }
        if (i <= 134) {
            if (i < 134) this.staging[i - 6] = byte;
            this.checksum ^= byte;
            return echo;
        }
        if (i === 135) return 0x5c;
        if (i === 136) return 0x5d;
        if (at >= cardSize) return this.end(255);
        if (this.checksum) return this.end(0x4e);
        this.flag = 0;
        if (this.staging.some((v, n) => this.#image[at + n] !== v)) {
            this.#image.set(this.staging, at);
            this.#changed?.(at);
        }
        return this.end(0x47);
    }
}
