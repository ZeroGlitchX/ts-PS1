import { bits, centered, type Control, type PadMode, type Sample } from "./controller.js";
import { calibration, stickAxes, type Calibration } from "./sticks.js";
export type { Control };

export const digitalControls: Control[] = [
    "up", "down", "left", "right", "cross", "circle", "square", "triangle",
    "l1", "r1", "l2", "r2", "select", "start"
];
export const controls: Control[] = [...digitalControls, "l3", "r3"];
export const labels: Record<Control, string> = {
    up: "Up", down: "Down", left: "Left", right: "Right", select: "Select", start: "Start",
    square: "Square", triangle: "Triangle", circle: "Circle", cross: "Cross",
    l3: "L3", r3: "R3", l1: "L1", r1: "R1", l2: "L2", r2: "R2"
};
export type Bindings = Record<Control, string[]>;
export interface Profile { layout: "position" | "swapped" | "custom"; map: Bindings; sticks: Calibration }
export interface Pad {
    id: string;
    mapping: string;
    buttons: ReadonlyArray<{ pressed: boolean }>;
    axes: readonly number[];
}

export function profileId(pad: Pad) {
    return [pad.id, pad.mapping, pad.buttons.length, pad.axes.length].join("|");
}

export function readInputs(pad: Pad): string[] {
    const inputs: string[] = [];
    pad.buttons.forEach((button, i) => { if (button.pressed) inputs.push("B" + i); });
    pad.axes.forEach((value, i) => {
        if (Math.abs(value) > 0.5 && Math.abs(value) <= 1) inputs.push("A" + i + (value < 0 ? "-" : "+"));
    });
    return inputs;
}

function available(pad: Pad, code: string) {
    if (/^B\d+$/.test(code)) return +code.slice(1) < pad.buttons.length;
    return /^A\d+[+-]$/.test(code) && +code.slice(1, -1) < pad.axes.length;
}

export function preset(pad: Pad, layout: "position" | "swapped" = "position"): Profile {
    // Standard browser numbering follows physical positions, regardless of the printed legends.
    const swap = layout === "swapped";
    function direction(button: number, axis: number, sign: string) {
        const codes = ["B" + button, "A" + axis + sign];
        if (pad.mapping !== "standard" && pad.axes.length >= 8) codes.push("A" + (axis + 6) + sign);
        return codes;
    }
    const map: Bindings = {
        up: direction(12, 1, "-"), down: direction(13, 1, "+"),
        left: direction(14, 0, "-"), right: direction(15, 0, "+"),
        cross: [swap ? "B1" : "B0"], circle: [swap ? "B0" : "B1"], square: ["B2"], triangle: ["B3"],
        l1: ["B4"], r1: ["B5"], l2: ["B6"], r2: ["B7"], select: ["B8"], start: ["B9"],
        l3: ["B10"], r3: ["B11"]
    };
    for (const key of controls) map[key] = map[key].filter(code => available(pad, code));
    return { layout, map, sticks: calibration(pad.axes.length) };
}

export function restore(pad: Pad, value?: Profile): Profile {
    const profile = preset(pad, value?.layout === "swapped" ? "swapped" : "position");
    profile.sticks = calibration(pad.axes.length, value?.sticks);
    if (value?.layout !== "custom") return profile;

    // Older profiles have 14 assignments. Add stick clicks only where the
    // default button was free, retaining e.g. a user's previous B10 remap.
    const map = value.map;
    const valid = (key: Control) => Array.isArray(map?.[key]) &&
        map[key].every(code => typeof code === "string" && available(pad, code));
    if (!digitalControls.every(valid)) return profile;
    if (map.l3 === undefined && map.r3 === undefined) {
        const free = (code: string) => !digitalControls.some(k => map[k].includes(code));
        profile.map = { ...map, l3: profile.map.l3.filter(free), r3: profile.map.r3.filter(free) };
    } else if (valid("l3") && valid("r3")) {
        profile.map = map;
    } else return profile;
    profile.layout = "custom";
    return profile;
}

export function bind(map: Bindings, key: Control, code: string) {
    const other = controls.find(k => map[k].includes(code));
    if (other === key) return;
    if (other) map[other] = map[key];
    map[key] = [code];
}

export function maskFor(map: Bindings, inputs: string[]) {
    let mask = 0;
    for (const key of controls) {
        if (map[key].some(code => inputs.includes(code))) mask |= bits[key];
    }
    return mask;
}

// A channel assigned to a stick cannot double as a switch in analog mode.
// Use this same rule for play, the button editor and the guided test.
export function switchInputs(mode: PadMode, profile: Profile, inputs: string[]) {
    if (mode !== "analog") return inputs;
    return inputs.filter(code => code[0] !== "A" ||
        !profile.sticks.axes.some(a => a.source === Number(code.slice(1, -1))));
}

export function samplePad(mode: PadMode, profile: Profile, pad: Pad, inputs: string[]): Sample {
    if (mode !== "analog") {
        return { mode, mask: maskFor(profile.map, inputs) & ~(bits.l3 | bits.r3), axes: centered };
    }
    const switches = switchInputs(mode, profile, inputs);
    return { mode, mask: maskFor(profile.map, switches), axes: stickAxes(profile.sticks, pad.axes) };
}

// Reserve pinned pads before automatic assignments, including after reconnect.
export function assignPorts(ids: string[], desired: string[], previous: string[]): string[] {
    const free = new Set(ids);
    const ports = desired.map(id => id && free.delete(id) ? id : "");
    for (const i of [0, 1]) {
        if (!desired[i] && free.delete(previous[i])) ports[i] = previous[i];
    }
    for (const i of [0, 1]) {
        if (desired[i] || ports[i]) continue;
        ports[i] = free.values().next().value ?? "";
        free.delete(ports[i]);
    }
    return ports;
}

export class ButtonTest {
    results: string[] = [];
    waiting = true;
    warning = "";
    private readonly rest: string[];

    constructor(inputs: string[], readonly keys: Control[] = controls) {
        // Unpressed analog triggers on some raw devices report minus one.
        this.rest = inputs.filter(code => /^A[2-5]-$/.test(code));
    }
    get current() { return this.keys[this.results.length]; }

    sample(inputs: string[]) {
        const active = inputs.filter(code => !this.rest.includes(code));
        if (!active.length) { this.waiting = false; return; }
        if (this.waiting || !this.current) return;
        this.waiting = true;
        const prior = this.results.indexOf(active[0]);
        if (active.length > 1) this.warning = "Press one control at a time.";
        else if (prior >= 0) this.warning = "Already assigned to " + labels[this.keys[prior]] + ".";
        else {
            this.warning = "";
            this.results.push(active[0]);
        }
    }

    mapping(original: Bindings): Bindings {
        const map = { ...original };
        // Keep a secondary directional input unless it has been reassigned.
        controls.forEach((key, i) => {
            const code = i < this.keys.length ? this.results[i] : undefined;
            map[key] = code && !original[key].includes(code) ? [code] :
                original[key].filter(c => c === code || !this.results.includes(c));
        });
        return map;
    }
}
