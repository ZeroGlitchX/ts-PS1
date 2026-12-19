/** Random access keeps the browser and CLI from buffering whole discs. */
export interface DiscFile {
    name: string;
    size: number;
    read(offset: number, length: number): Promise<Uint8Array>;
}

interface Track {
    file: DiscFile;
    mode: string;
    start: number;
    indices: number[];
    pre?: number;
    post?: number;
}

function basename(name: string) {
    return name.split(/[/\\]/).pop()!.toLowerCase();
}

async function read(file: DiscFile, offset: number, length: number) {
    if (offset + length > file.size) throw new Error("Data track is too short for a volume descriptor.");
    const data = await file.read(offset, length);
    if (data.length !== length) throw new Error("Incomplete file read.");
    return data;
}

function time(value: string) {
    const match = /^(\d{1,3}):([0-5]\d):(\d\d)$/.exec(value);
    if (!match || +match[3] >= 75) throw new Error("Invalid CUE timestamp.");
    return (+match[1] * 60 + +match[2]) * 75 + +match[3];
}

// Decode UTF-8, with a fallback for older single-byte sheets. Avoid
// spreading a whole CUE into a single variadic call on small JS stacks.
function cueText(raw: Uint8Array) {
    let text = "";
    for (let i = 0; i < raw.length; i += 1024) text += String.fromCharCode(...raw.subarray(i, i + 1024));
    text = text.replace(/^\xef\xbb\xbf/, "");
    try {
        return decodeURIComponent(text.replace(/[%\x80-\xff]/g, ch => "%" + ch.charCodeAt(0).toString(16)));
    } catch {
        return text;
    }
}

/** Deliberately narrow. Only resolve BINARY tracks in the supplied selection.
 * INDEX values are offsets in their file. Virtual gaps add no bytes here. */
async function parseCue(cue: DiscFile, files: DiscFile[]): Promise<Track[]> {
    if (!cue.size || cue.size > 65536) throw new Error("Select a nonempty CUE sheet up to 64 KiB.");
    const tracks: Track[] = [];
    const used = new Set<DiscFile>();
    let file: DiscFile | undefined, track: Track | undefined;
    const raw = await read(cue, 0, cue.size);
    for (const line of cueText(raw).split(/[\n\r]+/)) {
        const field = line.trim();
        if (!field || /^(REM|TITLE|PERFORMER|SONGWRITER|CATALOG|ISRC|FLAGS)\b/i.test(field)) continue;
        const source = /^FILE\s+(?:"([^"]+)"|(\S+))\s+BINARY$/i.exec(field);
        if (source) {
            if (file && !track) throw new Error("Missing TRACK after FILE.");
            const name = basename(source[1] ?? source[2]);
            const matches = files.filter(f => basename(f.name) === name && name.endsWith(".bin"));
            if (matches.length !== 1) throw new Error("Select the CUE with each referenced BIN file exactly once.");
            file = matches[0];
            if (used.has(file)) throw new Error("Repeated FILE directive.");
            used.add(file);
            track = undefined;
            continue;
        }
        const header = /^TRACK\s+(\d{1,2})\s+(MODE[12]\/2352|AUDIO)$/i.exec(field);
        if (header && file) {
            const mode = header[2].toUpperCase();
            const wrongMode = tracks.length === 0 ? mode === "AUDIO" : mode !== "AUDIO";
            if (+header[1] !== tracks.length + 1 || wrongMode) {
                throw new Error("Expected data track 01 followed by sequential audio tracks.");
            }
            track = { file, mode, start: -1, indices: [] };
            tracks.push(track);
            continue;
        }
        const gap = /^(PRE|POST)GAP\s+(\S+)$/i.exec(field);
        if (gap && track) {
            const kind = gap[1].toUpperCase() === "PRE" ? "pre" : "post";
            if (track[kind] !== undefined || (kind === "pre" ? track.indices.length : track.start < 0)) {
                throw new Error("Misplaced CUE gap.");
            }
            track[kind] = time(gap[2]);
            continue;
        }
        const index = /^INDEX\s+(\d\d)\s+(\S+)$/i.exec(field);
        if (!index || !track) throw new Error("Unsupported CUE. Use BINARY tracks with a Mode 1 or Mode 2 data track.");
        const sector = time(index[2]);
        const n = +index[1];
        if (track.indices[n] !== undefined) throw new Error("Repeated INDEX " + index[1] + ".");
        if (track.post !== undefined || (track.indices.length ? n !== track.indices.length : n > 1) ||
            (n > 0 && sector <= track.indices[n - 1])) throw new Error("Out-of-order CUE index.");
        track.indices[n] = sector;
        if (n === 1) track.start = sector;
    }
    if (!tracks.length || !track || used.size !== files.length) throw new Error("Select one CUE and only its tracks.");
    for (const [i, t] of tracks.entries()) {
        if (t.start < 0 || t.start * 2352 >= t.file.size || t.file.size % 2352) {
            throw new Error("Check INDEX 01 and the length of each raw track.");
        }
        const prev = tracks[i - 1];
        if (prev?.file === t.file && (t.indices[0] ?? t.start) <= Math.max(prev.indices.at(-1)!, prev.start + (i === 1 ? 16 : 0))) {
            throw new Error("Overlapping CUE tracks.");
        }
    }
    return tracks;
}

export const bcd = (value: number) => Math.floor(value / 10) * 16 + value % 10;
export const msf = (frames: number) => [bcd(Math.floor(frames / 4500)), bcd(Math.floor(frames / 75) % 60), bcd(frames % 75)];

export interface DiscTrack {
    number: number;
    mode: string;
    first: number; // pregap begins
    start: number; // INDEX 01 (LBA 0 for the first track)
    end: number;   // exclusive, including POSTGAP
    indices: number[];
    stored: number;
    storedEnd: number;
    file: DiscFile;
    fileStart: number;
}

export interface Sector {
    lba: number;
    track: number;
    index: number;
    gap: boolean;
    raw: Uint8Array;
    mode: number; // 0 for CD audio
    data: Uint8Array;
}

function layout(tracks: Track[], stride: number) {
    let cursor = 0;
    return tracks.map((t, i): DiscTrack => {
        const next = tracks[i + 1];
        const from = t.indices[0] ?? (tracks[i - 1]?.file === t.file ? t.start : 0);
        const to = next?.file === t.file ? next.indices[0] ?? next.start : t.file.size / stride;
        if (to <= t.indices.at(-1)!) throw new Error("CUE index exceeds track length.");
        const lead = t.start - from + (t.pre ?? 0);
        const first = i === 0 ? -150 : cursor;
        const start = i === 0 ? 0 : first + lead;
        const storedEnd = start + to - t.start;
        cursor = storedEnd + (t.post ?? 0);
        if (cursor + 150 >= 450000) throw new Error("Disc exceeds the two-digit minute range.");
        return { number: i + 1, mode: t.mode, first, start, end: cursor,
            indices: t.indices.map(n => n - t.start + start),
            stored: start + from - t.start, storedEnd, file: t.file, fileStart: t.start };
    });
}

// Cooked files lack sync, header and parity. Synthesize the address for
// GetlocL and raw reads. The unavailable check bytes stay zero.
function unpack(lba: number, track: DiscTrack, index: number, bytes?: Uint8Array): Sector {
    const gap = !bytes;
    const raw = bytes?.length === 2352 ? bytes : new Uint8Array(2352);
    const result = { lba, track: track.number, index, gap, raw };
    if (track.mode === "AUDIO") return { ...result, mode: 0, data: raw };
    if (bytes !== raw) {
        raw.fill(255, 1, 11);
        raw.set(msf(lba + 150), 12);
        raw[15] = track.mode === "MODE2/2352" ? 2 : 1;
        if (bytes) raw.set(bytes, 16);
    }
    if (raw[0] || raw[11] || !raw.subarray(1, 11).every(b => b === 255)) {
        throw new Error("Missing raw sector sync. Choose a 2352-byte BIN or a 2048-byte ISO.");
    }
    const mode = raw[15];
    if (track.mode && track.mode !== "MODE" + mode + "/2352") throw new Error("CUE mode disagrees with the raw sector.");
    if (mode === 1) return { ...result, mode, data: raw.subarray(16, 2064) };
    if (mode !== 2 || !raw.subarray(16, 20).every((b, i) => b === raw[20 + i])) {
        throw new Error("Expected a Mode 1 or Mode 2 Form 1 or Form 2 sector with matching subheaders.");
    }
    return { ...result, mode, data: raw.subarray(24, 24 + (raw[18] & 32 ? 2324 : 2048)) };
}

export class DiscImage {
    readonly end: number;
    constructor(readonly tracks: DiscTrack[], private readonly stride: number,
        readonly info: { volume: string, name: string, format: string, tracks: number }) {
        this.end = tracks.at(-1)!.end;
    }

    locate(lba: number) {
        const track = this.tracks.find(t => lba >= t.first && lba < t.end);
        if (!track || !Number.isInteger(lba)) throw new Error("Sector is outside this disc.");
        let index = 0;
        while (track.indices[index + 1] <= lba) index++;
        return { track, index };
    }

    async sector(lba: number) {
        const { track, index } = this.locate(lba);
        const offset = (track.fileStart + lba - track.start) * this.stride;
        const bytes = lba >= track.stored && lba < track.storedEnd ?
            await read(track.file, offset, this.stride) : undefined;
        return unpack(lba, track, index, bytes);
    }

    // ISO extents stay inside the stored data track. Bound every host read
    // while still batching the sectors of a large executable.
    async extent(lba: number, size: number) {
        const t = this.tracks[0], count = Math.ceil(size / 2048);
        if (!Number.isInteger(lba) || !Number.isInteger(size) || lba < 0 || size < 0 ||
            size > 0x200800 || lba + count > t.storedEnd) throw new Error("Invalid ISO extent.");
        const bytes = new Uint8Array(size);
        for (let i = 0; i < count; i += 32) {
            const length = Math.min(32, count - i);
            const chunk = await read(t.file, (t.fileStart + lba + i) * this.stride, length * this.stride);
            for (let j = 0; j < length; j++) {
                const block = chunk.subarray(j * this.stride, (j + 1) * this.stride);
                const data = this.stride === 2048 ? block : unpack(lba + i + j, t, 1, block).data;
                if (data.length !== 2048) throw new Error("Expected a Form 1 filesystem sector.");
                const offset = (i + j) * 2048;
                bytes.set(data.subarray(0, size - offset), offset);
            }
        }
        return bytes;
    }
}

export async function openDisc(files: DiscFile[]) {
    if (files.some(f => /\.(7z|zip|rar)$/i.test(f.name))) throw new Error("Extract the archive before selecting a disc.");
    if (!files.length || files.length > 100) throw new Error("Choose one disc with up to 99 tracks.");
    const cue = files.find(f => /\.cue$/i.test(f.name));
    if (!cue && (files.length !== 1 || !/\.(bin|iso)$/i.test(files[0].name))) {
        throw new Error("Select one ISO, one raw BIN, or a CUE with its BIN files.");
    }
    const tracks = cue ? await parseCue(cue, files.filter(f => f !== cue)) :
        [{ file: files[0], start: 0, mode: "", indices: [0, 0] }];
    const { file, start } = tracks[0];
    const raw = /\.bin$/i.test(file.name);
    const stride = raw ? 2352 : 2048;
    if (file.size % stride) throw new Error("Partial sector. Check the disc format and file length.");
    const sector = await read(file, (start + 16) * stride, stride);
    const toc = layout(tracks, stride);
    const descriptor = unpack(16, toc[0], 1, sector);
    if (descriptor.data.length !== 2048) throw new Error("Expected a Mode 1 or Mode 2 Form 1 sector.");
    if (String.fromCharCode(...descriptor.data.subarray(0, 7)) !== "\x01CD001\x01") {
        throw new Error("No ISO 9660 primary volume descriptor at sector 16.");
    }
    const volume = String.fromCharCode(...descriptor.data.subarray(40, 72)).replace(/[^\x20-\x7e]/g, " ").trim();
    return new DiscImage(toc, stride, { volume, name: (cue ?? file).name, format: raw ? "Mode " + sector[15] : "ISO 9660", tracks: tracks.length });
}

export async function inspectDisc(files: DiscFile[]) {
    return (await openDisc(files)).info;
}
