// Bit positions on the wire. The host keeps pressed = 1 until the poll.
export const bits = {
    select: 0x0001, l3: 0x0002, r3: 0x0004, start: 0x0008,
    up: 0x0010, right: 0x0020, down: 0x0040, left: 0x0080,
    l2: 0x0100, r2: 0x0200, l1: 0x0400, r1: 0x0800,
    triangle: 0x1000, circle: 0x2000, cross: 0x4000, square: 0x8000
} as const;
export type Control = keyof typeof bits;

// The host uses the natural left/right order. Only the wire format reverses it.
export type Axes = readonly [leftX: number, leftY: number, rightX: number, rightY: number];
export const centered: Axes = [128, 128, 128, 128];

export type PadMode = "digital" | "dualshock" | "analog";
export interface Sample {
    mode: PadMode;
    mask: number;
    axes: Axes;
}

// Sampled replies to 01 42 ... . The first byte is idle high. SIO timing,
// ACK, configuration commands and mode locking belong to the serial device.
export function digitalReply(pressed: number): Uint8Array {
    const buttons = (~pressed & 0xffff) | bits.l3 | bits.r3;
    return Uint8Array.of(0xff, 0x41, 0x5a, buttons & 0xff, buttons >>> 8);
}

export function pollReply({ mode, mask, axes }: Sample): Uint8Array {
    if (mode !== "analog") return digitalReply(mask);
    const buttons = ~mask & 0xffff;
    return Uint8Array.of(0xff, 0x73, 0x5a, buttons & 0xff, buttons >>> 8,
        axes[2], axes[3], axes[0], axes[1]);
}
