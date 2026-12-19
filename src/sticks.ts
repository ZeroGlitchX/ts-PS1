import type { Axes } from "./controller.js";

export interface Axis {
    source: number; // -1 leaves the channel centered
    center: number;
    invert: boolean;
}

export interface Calibration {
    axes: Axis[];
    deadZone: [number, number]; // radial percentage for each stick
}

function axis(source: number): Axis {
    return { source, center: 0, invert: false };
}

export function calibration(count: number, saved?: Calibration): Calibration {
    const defaults: Calibration = {
        axes: [0, 1, 2, 3].map(i => axis(i < count ? i : -1)),
        deadZone: [12, 12]
    };
    if (!saved || !Array.isArray(saved.axes) || saved.axes.length !== 4 ||
        !Array.isArray(saved.deadZone) || saved.deadZone.length !== 2 ||
        !saved.deadZone.every(n => Number.isInteger(n) && n >= 0 && n <= 40)) return defaults;
    const used = new Set<number>();
    for (const a of saved.axes) {
        if (!a || !Number.isInteger(a.source) || a.source < -1 || a.source >= count || used.has(a.source) ||
            !Number.isFinite(a.center) || Math.abs(a.center) > .25 || typeof a.invert !== "boolean") return defaults;
        if (a.source >= 0) used.add(a.source);
    }
    return saved;
}

// Swap conflicts so a controller can be reconfigured in either order.
// Offsets belong to the physical axes. Inversion belongs to the output.
export function assignAxis(config: Calibration, channel: number, source: number) {
    const axes = config.axes;
    const target = axes[channel];
    if (source === target.source) return;
    const other = source < 0 ? undefined : axes.find(a => a.source === source);
    const offset = other?.center ?? 0;
    if (other) {
        other.source = target.source;
        other.center = target.center;
    }
    target.source = source;
    target.center = offset;
}

export function setCenters(config: Calibration, raw: readonly number[]): boolean {
    const offsets = config.axes.map(a => a.source < 0 ? 0 : raw[a.source]);
    if (offsets.some(v => !Number.isFinite(v) || Math.abs(v) > .25)) return false;
    config.axes.forEach((a, i) => a.center = offsets[i]);
    return true;
}

function normalized(a: Axis, raw: readonly number[]): number {
    const value = raw[a.source];
    if (a.source < 0 || !Number.isFinite(value) || Math.abs(value) > 1) return 0;
    const delta = value - a.center;
    const range = delta < 0 ? 1 + a.center : 1 - a.center;
    return (a.invert ? -delta : delta) / range;
}

export function stickByte(value: number): number {
    return Math.round(128 + Math.max(-1, Math.min(1, value)) * (value < 0 ? 128 : 127));
}

// Remove the radial dead zone and expand the remaining travel. Preserve
// independent full-scale corners on devices with a square range.
function gain(x: number, y: number, percent: number) {
    const radius = Math.min(1, Math.hypot(x, y));
    const dead = percent / 100;
    return radius <= dead ? 0 : (radius - dead) / ((1 - dead) * radius);
}

export function stickAxes(config: Calibration, raw: readonly number[]): Axes {
    const [lx, ly, rx, ry] = config.axes;
    const x = normalized(lx, raw), y = normalized(ly, raw);
    const u = normalized(rx, raw), v = normalized(ry, raw);
    const left = gain(x, y, config.deadZone[0]), right = gain(u, v, config.deadZone[1]);
    return [stickByte(x * left), stickByte(y * left), stickByte(u * right), stickByte(v * right)];
}
