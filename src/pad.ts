import { centered, pollReply, type Axes, type PadMode } from "./controller.js";

export type PadType = "digital" | "dualshock" | "none";

// One accessory, with independent switch, lock and configuration state.
// Polls sample all inputs together and keep them stable until the last byte.
export class Pad {
    private kind: PadType = "dualshock";
    private analog = false;
    private config = false;
    private lock = false;
    private buttons = 0;
    private axes: Axes = centered;
    private position = 0;
    private command = 0;
    private readonly params = new Uint8Array(6);
    private readonly mapping = new Uint8Array(6).fill(255);
    private reply: Uint8Array = new Uint8Array(0);
    private switched = false;
    private configured = false;
    small = 0;
    large = 0;

    get type() { return this.kind; }
    get locked() { return this.lock; }
    get configuring() { return this.config; }
    get mode(): PadMode { return this.analog ? "analog" : this.kind === "dualshock" ? "dualshock" : "digital"; }
    get more() { return this.position > 0; }

    connect(kind: PadType) {
        this.kind = kind;
        this.buttons = 0;
        this.axes = centered;
        this.config = this.lock = this.analog = this.configured = this.switched = false;
        this.mapping.fill(255);
        this.small = this.large = 0;
        this.deselect();
    }

    sample(buttons: number, axes: Axes = centered) {
        this.buttons = buttons;
        this.axes = axes;
    }

    toggle() {
        if (this.kind !== "dualshock" || this.lock || this.more) return false;
        this.analog = !this.analog;
        this.config = false;
        this.switched = this.configured;
        this.mapping.fill(255);
        this.small = this.large = 0;
        return true;
    }

    deselect() { this.position = 0; }

    private begin(cmd: number) {
        this.command = cmd;
        if (cmd === 0x42 || (!this.config && cmd === 0x43 && this.kind === "dualshock")) {
            this.reply = pollReply({ mode: this.config ? "analog" : this.mode, mask: this.buttons, axes: this.axes });
            if (cmd === 0x42 && this.configured && !this.analog && !this.config) {
                // Extra motor slots extend even a digital reply by whole pairs.
                let last = 5;
                while (last >= 2 && this.mapping[last] > 1) last--;
                if (last >= 2) {
                    const pairs = (last >> 1) + 1;
                    const packet = new Uint8Array(3 + pairs * 2).fill(255);
                    packet.set(this.reply);
                    packet[1] = 0x40 | pairs;
                    this.reply = packet;
                }
            }
            if (this.config) this.reply[1] = 0xf3;
            else if (this.switched) this.reply[2] = 0;
            return true;
        }
        if (!this.config) return false;
        const reply = this.reply = Uint8Array.of(255, 0xf3, 0x5a, 0, 0, 0, 0, 0, 0);
        switch (cmd) {
            case 0x43: case 0x44: case 0x46: case 0x4c: break;
            case 0x45: reply.set([1, 2, +this.analog, 2, 1, 0], 3); break;
            case 0x47: reply.set([2, 0, 1, 0], 5); break;
            case 0x48: reply[7] = 1; break;
            case 0x4d: reply.set(this.mapping, 3); break;
            default: return false;
        }
        return true;
    }

    private finish() {
        switch (this.command) {
            case 0x42:
                if (this.kind !== "dualshock" || this.config) break;
                this.small = this.large = 0;
                if (!this.configured) {
                    if ((this.params[0] & 0xc0) === 0x40) this.small = this.params[1] & 1;
                } else {
                    for (let i = 0; i < this.reply.length - 3; i++) {
                        if (this.mapping[i] === 0) this.small = this.params[i] & 1;
                        if (this.mapping[i] === 1) this.large = this.params[i];
                    }
                }
                break;
            case 0x43:
                this.config = this.params[0] === 1;
                if (this.config) {
                    this.small = this.large = 0;
                    this.configured = true;
                    this.switched = false;
                }
                break;
            case 0x44:
                if (this.params[0] < 2) this.analog = !!this.params[0];
                this.lock = (this.params[1] & 3) === 3;
                break;
            case 0x4d:
                this.mapping.set(this.params);
                this.small = this.large = 0;
                break;
        }
    }

    exchange(byte: number) {
        const i = this.position;
        if (!i) {
            this.position = byte === 1 && this.kind !== "none" ? 1 : -1;
            return 255;
        }
        if (i < 0 || (i === 1 && !this.begin(byte))) {
            this.position = -1;
            return 255;
        }
        if (i >= 3) this.params[i - 3] = byte;
        if (i === 3 && this.command === 0x46 && byte < 2) {
            this.reply.set(byte ? [1, 1, 1, 20] : [1, 2, 0, 10], 5);
        }
        if (i === 3 && this.command === 0x4c && byte < 2) this.reply[6] = byte ? 7 : 4;
        if (++this.position === this.reply.length) {
            this.finish();
            this.position = -1; // Require a new select before another address.
        }
        return this.reply[i];
    }
}
