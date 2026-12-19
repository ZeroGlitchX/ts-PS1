import { bcd, msf, type DiscImage, type Sector } from "./disc.js";
import { CdAudio } from "./cdAudio.js";
import type { Interrupts } from "./timers.js";

// Mechanical times are provisional. Stream cadence is exact at 33.8688 MHz.
const sectorTime = 451584;
const ack = 0xc4e1;
const fromBCD = (n: number) => (n & 15) < 10 && n < 160 ? 10 * (n >>> 4) + (n & 15) : -1;

enum Action { None, SeekL, SeekP, Read, Play, Pause, Stop, Spin, Identify, Toc }

interface Request {
    ready: Promise<void>;
    cancel: () => void;
    done: boolean;
    sector?: Sector;
}

export class Cdrom {
    next = Infinity;
    private image?: DiscImage;
    private index = 0;
    private readonly params = new Uint8Array(16);
    private count = 0;
    private readonly result = new Uint8Array(16);
    private length = 0;
    private readAt = 0;
    private flags = 0;
    private enable = 0;
    private command = 0;
    private commandAt = Infinity;
    private action = Action.None;
    private actionAt = Infinity;
    private request?: Request;
    private mode = 0x20;
    private filterFile = 0;
    private filterChannel = 0;
    private motor = false;
    private opened = false;
    private state = 0;
    private target?: number;
    private cursor = 0;
    private location = 0;
    private header?: Uint8Array;
    private buffered?: Uint8Array;
    private data?: Uint8Array;
    private position = 0;
    private readonly mix = new Uint8Array(4);
    readonly volume = Uint8Array.of(128, 0, 128, 0);
    readonly decoder = new CdAudio();
    muted = false;
    audio?: (sector: Sector, clock: number) => void;
    trace?: (tick: number, reason: number, result: number[]) => void;

    constructor(private readonly irq: Interrupts, private readonly cancelDma: () => void) {}

    private get status() {
        return this.state | (this.motor ? 2 : 0) | (!this.image || this.opened ? 16 : 0);
    }
    private get period() { return this.mode & 128 ? sectorTime / 2 : sectorTime; }
    private get available() { return !!this.data && this.position < this.data.length; }
    private get pending() { return this.commandAt !== Infinity; }

    private schedule(now: number) {
        // A completion may become due while INT3 is outstanding. The next
        // response cannot replace that FIFO until the guest acknowledges it.
        this.next = this.flags ? Infinity : Math.max(now + 1, Math.min(this.commandAt, this.actionAt));
    }

    private reply(now: number, reason: number, result = [this.status]) {
        this.flags = reason;
        this.result.fill(0);
        this.result.set(result);
        this.length = result.length;
        this.readAt = 0;
        if (this.flags & this.enable) this.irq.request(2);
        this.trace?.(now, reason, result);
    }

    private error(now: number, code: number) {
        this.reply(now, 5, [this.status | 1, code]);
    }

    private clearData() {
        this.position = 0;
        this.data = this.buffered = undefined;
        this.cancelDma();
    }

    private stopAction() {
        this.decoder.reset();
        this.request?.cancel();
        this.request = undefined;
        this.actionAt = Infinity;
        this.action = Action.None;
        this.state = 0;
    }

    private reset() {
        this.stopAction();
        this.clearData();
        this.commandAt = Infinity;
        this.target = this.header = undefined;
        this.count = this.length = this.readAt = this.flags = 0;
        this.result.fill(0);
        this.location = this.cursor = 0;
        this.mode = 0x20;
        this.filterChannel = this.filterFile = 0;
        this.muted = false;
        this.motor = !!this.image;
    }

    // A cold mount has no lid event. A live replacement always goes through
    // the open state so old sector data cannot leak into the next disc.
    mount(image: DiscImage | undefined, now: number) {
        const change = !!this.image || !image;
        if (change) {
            this.image = undefined;
            this.reset();
            this.opened = true;
            this.reply(now, 5, [0x14, 8]);
        }
        this.image = image;
        this.motor = !!image;
        this.schedule(now);
    }

    private pop() {
        if (!this.data) return 0;
        const n = this.data.length;
        return this.data[this.position < n ? this.position++ : n - (n === 2048 ? 8 : 4)];
    }

    ready(fromRam: boolean) { return !fromRam && this.available; }
    dmaRead() { return (this.pop() | (this.pop() << 8) | (this.pop() << 16) | (this.pop() << 24)) >>> 0; }

    read(mask: number) {
        let value = this.index | (this.count === 0 ? 8 : 0) | (this.count < 16 ? 16 : 0) |
            (this.readAt < this.length ? 32 : 0) | (this.available ? 64 : 0) | (this.pending ? 128 : 0);
        if (mask & 0xff00) value |= this.result[this.readAt++ & 15] << 8;
        if (mask & 0xff0000) value |= this.pop() << 16;
        if (mask & 0xff000000) {
            // LHU at 1802 consumes two successive sector bytes.
            const high = mask === 0xffff0000 ? this.pop() : 0xe0 | (this.index & 1 ? this.flags : this.enable);
            value |= high << 24;
        }
        return value >>> 0;
    }

    write(data: number, mask: number, now: number) {
        if (mask & 255) this.index = data & 3;
        const a = (data >>> 8) & 255, b = (data >>> 16) & 255, c = data >>> 24;
        if (this.index === 0) {
            if (mask & 0xff00) {
                this.command = a;
                this.commandAt = now + (a === 10 || a === 30 ? 0x13cce : ack);
            }
            if (mask & 0xff0000 && this.count < 16) this.params[this.count++] = b;
            if (mask & 0xff000000) {
                if (!(c & 128)) {
                    // Clearing BFRD rewinds the current sector. A newer sector
                    // already delivered by the drive takes precedence.
                    this.buffered ??= this.data;
                    this.data = undefined;
                    this.position = 0;
                } else if (!this.available && this.buffered) {
                    this.data = this.buffered;
                    this.position = 0;
                    this.buffered = undefined;
                }
            }
        } else if (this.index === 1) {
            const asserted = this.enable & this.flags;
            if (mask & 0xff0000) this.enable = b & 31;
            if (mask & 0xff000000) {
                this.flags &= ~c;
                if (c & 64) this.count = 0;
                if (c & 128) this.reset();
            }
            if (!asserted && (this.enable & this.flags)) this.irq.request(2);
        } else if (this.index === 2) {
            if (mask & 0xff0000) this.mix[0] = b;
            if (mask & 0xff000000) this.mix[1] = c;
        } else {
            if (mask & 0xff00) this.mix[2] = a;
            if (mask & 0xff0000) this.mix[3] = b;
            if ((mask & 0xff000000) && (c & 32)) this.volume.set(this.mix);
        }
        this.schedule(now);
    }

    // Reissue a host read for the restored LBA without resetting any guest
    // registers, deadlines, IRQs, buffers or DMA channels.
    resumeMedia(source: Cdrom) {
        this.image = source.image;
        this.start(this.action, this.actionAt);
    }

    private start(action: Action, deadline: number) {
        this.action = action;
        this.actionAt = deadline;
        if ((action !== Action.Read && action !== Action.Play && action !== Action.SeekL) ||
            !this.image || this.cursor >= this.image.end || this.cursor < -150) return;
        // Stage one host read. Its completion cannot change any guest state
        // until the emulated deadline. Cancellation also releases the waiter.
        let resolve!: () => void;
        const ready = new Promise<void>(done => { resolve = done; });
        const request: Request = { ready, done: false, cancel: resolve };
        this.request = request;
        this.image.sector(this.cursor).then(sector => { request.sector = sector; }, () => {}).then(() => {
            request.done = true;
            resolve();
        });
    }

    // Return false to an abandoned run if the lid opened during host I/O.
    waiting(now: number) {
        const request = this.request;
        if (this.actionAt <= now && this.commandAt > this.actionAt && request && !request.done) {
            return request.ready.then(() => this.request === request);
        }
        return undefined;
    }

    advance(now: number) {
        if (this.commandAt <= this.actionAt) {
            this.commandAt = Infinity;
            const n = this.count;
            this.count = 0;
            this.execute(now, this.command, n);
        } else {
            const sector = this.request?.sector;
            this.request = undefined;
            this.actionAt = Infinity;
            this.complete(now, sector);
        }
        this.schedule(now);
    }

    private seek(now: number, action: Action) {
        const target = this.target ?? this.cursor;
        const distance = Math.abs(target - this.location);
        const stream = action === Action.Read || action === Action.Play;
        const travel = distance ? 2 * sectorTime + Math.floor(12000 * Math.sqrt(distance)) : 0;
        const delay = (this.motor ? 0 : 33_868_800) + travel;
        this.stopAction();
        this.clearData();
        this.header = this.target = undefined;
        this.cursor = target;
        this.motor = true;
        this.state = delay || !stream ? 64 : action === Action.Play ? 128 : 32;
        const period = action === Action.Play ? sectorTime : this.period;
        this.start(action, now + (stream ? delay + period : Math.max(delay, sectorTime)));
    }

    private execute(now: number, cmd: number, n: number) {
        const a = this.params[0], b = this.params[1], c = this.params[2];
        const expected = cmd === 2 ? 3 : cmd === 13 ? 2 :
            [14, 18, 20, 25].includes(cmd) ? 1 : 0;
        if (n !== expected && !(cmd === 3 && n === 1) && cmd !== 28) return this.error(now, 32);
        const disc = this.image, stat = this.status;
        if (!disc && ![1, 10, 14, 15, 25, 28].includes(cmd)) return this.error(now, 128);
        switch (cmd) {
            case 0x01:
                if (disc) this.opened = false;
                break;
            case 0x02: {
                const m = fromBCD(a), s = fromBCD(b), f = fromBCD(c);
                if (m < 0 || s < 0 || s >= 60 || f < 0 || f >= 75) return this.error(now, 16);
                this.target = (m * 60 + s) * 75 + f - 150;
                break;
            }
            case 0x03:
                if (n && a) {
                    const track = disc!.tracks[fromBCD(a) - 1];
                    if (!track) return this.error(now, 16);
                    this.target = track.start;
                }
                this.seek(now, Action.Play);
                break;
            case 0x06: case 0x1b: this.seek(now, Action.Read); break;
            case 0x07:
                if (this.motor) return this.error(now, 32);
                this.start(Action.Spin, now + 33_868_800);
                break;
            case 0x08: case 0x09: {
                const delay = cmd === 8 ? (this.motor ? this.mode & 128 ? 0x18a6076 : 0xd38aca : 0x1d7b)
                    : this.state ? this.mode & 128 ? 0x10bd93 : 0x21181c : 0x1df2;
                this.stopAction();
                this.start(cmd === 8 ? Action.Stop : Action.Pause, now + delay);
                if (cmd === 8) return this.reply(now, 3);
                break;
            }
            case 0x0a: case 0x1c:
                this.reset();
                if (cmd === 10) this.start(Action.Spin, now + sectorTime * 4);
                break;
            case 0x0b: case 0x0c: this.muted = cmd === 11; break;
            case 0x0d: this.filterFile = a; this.filterChannel = b; break;
            case 0x0e: this.mode = a; break;
            case 0x0f: return this.reply(now, 3, [stat, this.mode, 0, this.filterFile, this.filterChannel]);
            case 0x10:
                if (!this.header || this.state === 64) return this.error(now, 128);
                return this.reply(now, 3, [...this.header]);
            case 0x11: {
                const { track, index } = disc!.locate(this.location);
                return this.reply(now, 3, [bcd(track.number), bcd(index),
                    ...msf(Math.abs(this.location - track.start)), ...msf(this.location + 150)]);
            }
            case 0x12:
                if (a !== 1) return this.error(now, 16);
                this.stopAction();
                this.start(Action.Toc, now + sectorTime);
                break;
            case 0x13: return this.reply(now, 3, [stat, 1, bcd(disc!.tracks.length)]);
            case 0x14: {
                const start = a ? disc!.tracks[fromBCD(a) - 1]?.start : disc!.end;
                if (start === undefined) return this.error(now, 16);
                return this.reply(now, 3, [stat, ...msf(start + 150).slice(0, 2)]);
            }
            case 0x15: case 0x16: this.seek(now, cmd === 21 ? Action.SeekL : Action.SeekP); break;
            case 0x19:
                if (a === 0x20) return this.reply(now, 3, [0x97, 0x01, 0x10, 0xc2]);
                return this.error(now, 16);
            case 0x1a: case 0x1e:
                this.stopAction();
                this.start(cmd === 26 ? Action.Identify : Action.Toc, now + (cmd === 26 ? 0x4a00 : sectorTime * 4));
                break;
            default: return this.error(now, 64);
        }
        this.reply(now, 3, [stat]);
    }

    private complete(now: number, sector?: Sector) {
        const action = this.action;
        this.action = Action.None;
        if (action === Action.Identify) {
            // Image files have no physical license wobble. Model the target
            // North American drive profile without claiming authentication.
            return this.reply(now, 2, [this.status, 0, this.image!.info.format === "Mode 2" ? 32 : 0,
                0, 83, 67, 69, 65]);
        }
        if (action === Action.Stop) {
            this.motor = false;
            this.cursor = this.location = 0;
            this.target = this.header = undefined;
            this.clearData();
        }
        if (action === Action.Spin || action === Action.Toc) this.motor = !!this.image;
        if (action === Action.SeekP || action === Action.SeekL || action === Action.Read || action === Action.Play) {
            const stream = action === Action.Read || action === Action.Play;
            if (stream && this.cursor === this.image!.end && this.state !== 64) {
                this.state = 0;
                return this.reply(now, 4);
            }
            if (this.cursor >= this.image!.end || (action !== Action.SeekP && !sector) ||
                (action === Action.SeekL && !sector?.mode)) {
                this.state = 0;
                return this.reply(now, 5, [this.status | 4, 4]);
            }
            this.location = this.cursor;
            this.header = sector?.mode ? sector.raw.slice(12, 20) : undefined;
            if (stream) return this.deliver(now, action, sector!);
        }
        this.state = 0;
        this.reply(now, 2);
    }

    private deliver(now: number, action: Action, sector: Sector) {
        const playing = action === Action.Play;
        this.state = playing ? 128 : 32;
        const raw = sector.raw;
        const xa = sector.mode === 2 && (raw[18] & 0x44) === 0x44;
        if (!playing && !sector.mode && !(this.mode & 1)) {
            this.state = 0;
            return this.error(now, 64);
        }
        const selected = !(this.mode & 8) || (raw[16] === this.filterFile && raw[17] === this.filterChannel);
        if (playing || (!sector.mode && (this.mode & 1)) || (xa && (this.mode & 64))) {
            if (!sector.mode || (!playing && selected)) {
                this.decoder.enqueue(sector);
                if (!this.muted) this.audio?.(sector, now);
            }
        } else {
            this.buffered = this.mode & 32 ? raw.subarray(12) : sector.data.subarray(0, 2048);
            this.reply(now, 1);
        }
        this.cursor++;
        if (playing && (this.mode & 2) && this.cursor === this.image!.tracks[sector.track - 1].end) {
            this.state = 0;
            return this.reply(now, 4);
        }
        this.start(action, now + (playing ? sectorTime : this.period));
    }
}
