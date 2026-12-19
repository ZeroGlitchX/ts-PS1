import { bits, centered, type Axes, type Control, type Sample } from "./controller.js";
import { element } from "./dom.js";
import { setupGamepads } from "./padSetup.js";
import { stickByte } from "./sticks.js";
import type { Pad } from "./pad.js";

const keys: Record<string, Control> = {
    ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down",
    Enter: "start", ShiftLeft: "select", ShiftRight: "select",
    KeyZ: "cross", KeyX: "circle", KeyA: "square", KeyS: "triangle",
    KeyQ: "l1", KeyW: "r1", Digit1: "l2", Digit2: "r2", KeyC: "l3", KeyV: "r3"
};
const stickKeys = ["KeyF", "KeyH", "KeyT", "KeyG", "KeyJ", "KeyL", "KeyI", "KeyK"];

interface Drag {
    pointer: number;
    originX: number;
    originY: number;
    moved: boolean;
    x: number;
    y: number;
}

export function setupInput(output: (port: 1 | 2, sample: Sample) => void) {
    const buttons = document.querySelectorAll<HTMLElement>("[data-pad], .keyboard kbd");
    const dpad = document.querySelector<HTMLElement>(".dpad")!;
    const board = document.querySelector<HTMLElement>(".deck")!;
    const toggle = element<HTMLButtonElement>("analog");
    const sticks = [element<HTMLButtonElement>("left-stick"), element<HTMLButtonElement>("right-stick")];
    const drags: (Drag | undefined)[] = [];
    const taps: number[] = [];
    const sources = new Map<string | number, number>();
    const heldKeys = new Set<string>();
    let pad: Sample = { mode: "dualshock", mask: 0, axes: centered };
    const last: (Sample | undefined)[] = [];

    function showStick(i: number, x: number, y: number) {
        // The cap moves inside a circular well even when the device can
        // report the corners of a square. Leave the sampled bytes untouched.
        const dx = x - 128, dy = y - 128;
        const travel = 22 / Math.max(128, Math.hypot(dx, dy));
        sticks[i].style.setProperty("--dx", dx * travel + "%");
        sticks[i].style.setProperty("--dy", dy * travel + "%");
    }

    function publish(port: 1 | 2, sample: Sample) {
        const prev = last[port - 1];
        const { mode, mask, axes } = sample;
        if (prev?.mode === mode && prev.mask === mask && axes.every((v, i) => v === prev.axes[i])) return;
        last[port - 1] = sample;
        output(port, sample);
        if (port !== 1) return;
        if (prev?.mode !== mode) {
            const on = mode === "analog";
            toggle.disabled = mode === "digital";
            toggle.setAttribute("aria-pressed", String(on));
            toggle.title = toggle.disabled ? "Choose DualShock in Gamepad setup" : "Toggle analog mode (M)";
            sticks.forEach((stick, i) => {
                stick.disabled = !on;
                stick.title = on ? "Drag to move or tap for " + (i ? "R3" : "L3") :
                    toggle.disabled ? toggle.title : "Enable Analog to move the sticks";
            });
        }
        if (prev?.mask !== mask) {
            for (const node of buttons) {
                const control = (node.dataset.pad ?? node.dataset.key) as Control;
                node.classList.toggle("held", !!(mask & bits[control]));
            }
        }
        showStick(0, axes[0], axes[1]);
        showStick(1, axes[2], axes[3]);
    }

    // Take over only the stick being dragged. The other stick and any
    // unrelated switches remain live on the physical controller.
    function channel(i: number) {
        const drag = drags[i >> 1];
        if (drag) return i % 2 ? drag.y : drag.x;
        const neg = heldKeys.has(stickKeys[2 * i]), pos = heldKeys.has(stickKeys[2 * i + 1]);
        return neg || pos ? stickByte(Number(pos) - Number(neg)) : pad.axes[i];
    }
    function refresh() {
        if (!sources.size && !heldKeys.size && !drags[0] && !drags[1]) return publish(1, pad);
        let mask = pad.mask;
        for (const value of sources.values()) mask |= value;
        const axes: Axes = pad.mode === "analog" ? [channel(0), channel(1), channel(2), channel(3)] : centered;
        if (pad.mode !== "analog") mask &= ~(bits.l3 | bits.r3);
        publish(1, { mode: pad.mode, mask, axes });
    }
    function update(source: string | number, value: number) {
        if (value) sources.set(source, value);
        else sources.delete(source);
        refresh();
    }
    function clearSticks() {
        drags.length = 0;
        taps.forEach(timer => window.clearTimeout(timer));
        taps.length = 0;
        heldKeys.clear();
        for (const [source, value] of sources) {
            if (value & (bits.l3 | bits.r3)) sources.delete(source);
        }
    }
    function release() {
        sources.clear();
        clearSticks();
        pad = { mode: pad.mode, mask: 0, axes: centered };
        refresh();
        publish(2, { mode: last[1]?.mode ?? "dualshock", mask: 0, axes: centered });
    }
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", release);
    for (const dialog of document.querySelectorAll("dialog")) dialog.addEventListener("beforetoggle", release);
    const gamepads = setupGamepads((one, two) => {
        if (pad.mode !== one.mode) clearSticks();
        pad = one;
        refresh();
        publish(2, two);
    });
    toggle.onclick = gamepads.toggle;

    function direction(event: PointerEvent) {
        const rect = dpad.getBoundingClientRect();
        const x = (event.clientX - rect.left) / rect.width - .5;
        const y = (event.clientY - rect.top) / rect.height - .5;
        if (Math.hypot(x, y) < .1 || Math.max(Math.abs(x), Math.abs(y)) > .72) return 0;
        let mask = 0;
        if (Math.abs(x) > Math.abs(y) * .42) mask |= x < 0 ? bits.left : bits.right;
        if (Math.abs(y) > Math.abs(x) * .42) mask |= y < 0 ? bits.up : bits.down;
        return mask;
    }

    // A pointer belongs to its starting control until lift or cancellation.
    board.onpointerdown = event => {
        if (event.button !== 0) return;
        const target = (event.target as Element).closest<HTMLElement>(".dpad, [data-pad]");
        if (!target) return;
        event.preventDefault();
        const control = target.closest(".dpad") ? dpad : target;
        const index = sticks.findIndex(stick => stick === control);
        if (index >= 0) {
            if (drags[index] || pad.mode !== "analog") return;
            drags[index] = { pointer: event.pointerId, originX: event.clientX, originY: event.clientY,
                moved: false, x: 128, y: 128 };
            control.setPointerCapture(event.pointerId);
            refresh();
            return;
        }
        control.setPointerCapture(event.pointerId);
        update(event.pointerId, control === dpad ? direction(event) : bits[control.dataset.pad as Control]);
    };
    dpad.onpointermove = event => {
        if (dpad.hasPointerCapture(event.pointerId)) update(event.pointerId, direction(event));
    };
    sticks.forEach((stick, i) => {
        stick.onpointermove = event => {
            const drag = drags[i];
            if (!drag || drag.pointer !== event.pointerId) return;
            const travel = stick.clientWidth * .43;
            const x = (event.clientX - drag.originX) / travel, y = (event.clientY - drag.originY) / travel;
            const radius = Math.hypot(x, y);
            if (radius > .12) drag.moved = true;
            const scale = Math.max(1, radius);
            drag.x = stickByte(x / scale);
            drag.y = stickByte(y / scale);
            refresh();
        };
    });
    board.onpointerup = board.onpointercancel = board.onlostpointercapture = event => {
        const i = drags.findIndex(d => d?.pointer === event.pointerId);
        if (i >= 0) {
            const tap = !drags[i]!.moved && event.type === "pointerup";
            drags[i] = undefined;
            if (tap) {
                const pulse = "tap-" + i;
                update(pulse, i === 0 ? bits.l3 : bits.r3);
                window.clearTimeout(taps[i]);
                taps[i] = window.setTimeout(() => update(pulse, 0), 110);
            }
        }
        update(event.pointerId, 0);
    };
    board.oncontextmenu = event => event.preventDefault();

    window.addEventListener("keydown", event => {
        if (event.altKey || event.ctrlKey || event.metaKey || document.querySelector("dialog[open]")) return;
        const node = event.target as HTMLElement;
        if (event.code === "KeyM") {
            if (!event.repeat) toggle.click();
            return;
        }
        if (stickKeys.includes(event.code) && pad.mode === "analog") {
            event.preventDefault();
            heldKeys.add(event.code);
            refresh();
            return;
        }
        const ownKey = node.dataset.pad && (event.code === "Space" || event.code === "Enter");
        const name = ownKey ? node.dataset.pad as Control : keys[event.code];
        if (!name || (node.matches("input, select") && event.code.startsWith("Arrow"))) return;
        if (event.code === "Enter" && !ownKey && node.matches("button:focus-visible")) return;
        if (event.code !== "ShiftLeft" && event.code !== "ShiftRight") event.preventDefault();
        if (!event.repeat) update(event.code, bits[name]);
    });
    window.addEventListener("keyup", event => {
        heldKeys.delete(event.code);
        update(event.code, 0);
    });
    return {
        sample(pads: readonly Pad[]) {
            for (const [i, device] of pads.entries()) {
                const sample = last[i];
                if (!sample) continue;
                const kind = sample.mode === "digital" ? "digital" : "dualshock";
                if (device.type !== kind) device.connect(kind);
                if (sample.mode !== device.mode) device.toggle();
                device.sample(sample.mask, sample.axes);
            }
        },
        sync: gamepads.sync,
        silence: gamepads.silence
    };
}
