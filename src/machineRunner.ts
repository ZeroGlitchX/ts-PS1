// One owner for a complete PS1. Both playback paths run the same bounded slices.
import { directEntry, discEntry, firmwareReset, runBoot, type BootPath } from "./boot.js";
import type { Sample } from "./controller.js";
import type { DiscImage } from "./disc.js";
import type { Machine } from "./machine.js";
import type { Pad } from "./pad.js";
import type { Field } from "./scanout.js";
import { sampleClocks, sampleRate } from "./spu.js";
import { loadState, saveState, type Snapshot } from "./state.js";

export type Program = { kind: "disc" } | { kind: "firmware" | "exe"; bytes: Uint8Array };
export type Controls = readonly (Sample | undefined)[];
export type Feedback = Pick<Pad, "mode" | "type" | "small" | "large">;
export type Draw = (field?: Field, opposite?: Uint8Array) => void;
export interface Position {
    fields: number;
    tick: number;
    pads: Feedback[];
}
export interface Slice extends Position {
    reason?: string;
    clock: number;
    pcm: Int16Array<ArrayBuffer>;
    presented: boolean;
}
export interface Runner {
    step(controls: Controls, pcm: Int16Array<ArrayBuffer>): Promise<Slice>;
    mount(disc?: DiscImage): void | Promise<void>;
    save(profile: string): Promise<Snapshot>;
    restore(profile: string, state: Snapshot): Promise<Position>;
    close(): void;
}

export async function startProgram(program: Program, disc?: DiscImage) {
    if (program.kind === "disc") {
        if (!disc) throw new Error("Choose a disc first.");
        return (await discEntry(disc)).machine;
    }
    return program.kind === "firmware" ? firmwareReset(program.bytes, disc) : directEntry(program.bytes, disc);
}

export const pairs = sampleRate / 60;

export class MachineRunner implements Runner {
    private pcm = new Int16Array(0);
    private count = 0;
    private clock = 0;
    private field = 0;
    private closed = false;

    constructor(private machine: Machine, private readonly path: BootPath, private readonly draw: Draw) {
        this.connect();
    }

    private connect() {
        this.closed = false;
        this.field = this.machine.gpu.scan.fields;
        this.machine.spu.output = (clock, left, right) => {
            if (!this.count) this.clock = clock;
            this.pcm[this.count++] = left;
            this.pcm[this.count++] = right;
        };
    }

    private position(): Position {
        const { gpu, tick, sio } = this.machine;
        const pads = sio.pads.map(({ type, mode, small, large }) => ({ type, mode, small, large }));
        return { tick, fields: gpu.scan.fields, pads };
    }

    get scan() { return this.machine.gpu.scan; }

    present() {
        this.draw(this.scan.last, this.scan.opposite?.pixels);
    }

    async step(controls: Controls, pcm: Int16Array<ArrayBuffer>): Promise<Slice> {
        const game = this.machine;
        for (const [i, pad] of game.sio.pads.entries()) {
            const sample = controls[i];
            if (!sample) continue;
            const kind = sample.mode === "digital" ? "digital" : "dualshock";
            if (pad.type !== kind) pad.connect(kind);
            if (sample.mode !== pad.mode) pad.toggle();
            pad.sample(sample.mask, sample.axes);
        }
        this.pcm = pcm;
        this.count = 0;
        const result = await runBoot(game, this.path, pairs * sampleClocks, { batchPolls: true });
        const presented = result.fields !== this.field;
        if (presented && !this.closed) {
            this.present();
            this.field = result.fields;
        }
        return { ...this.position(), presented, reason: result.reason, clock: this.clock,
            pcm: this.count === pcm.length ? pcm : pcm.subarray(0, this.count) };
    }

    mount(disc?: DiscImage) {
        this.machine.cd.mount(disc, this.machine.tick);
    }

    async save(profile: string) { return saveState(this.machine, profile); }

    async restore(profile: string, state: Snapshot) {
        const next = loadState(this.machine, profile, state);
        this.close();
        this.machine = next;
        this.connect();
        this.present();
        return this.position();
    }

    close() {
        this.closed = true;
        this.machine.spu.output = undefined;
        this.mount();
    }
}
