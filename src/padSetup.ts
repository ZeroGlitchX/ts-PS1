import { element, load, save } from "./dom.js";
import { centered, type PadMode, type Sample } from "./controller.js";
import { setupStickEditor } from "./stickSetup.js";
import { Feedback } from "./feedback.js";
import type { Feedback as PadFeedback } from "./machineRunner.js";
import { assignPorts, bind, ButtonTest, controls, digitalControls, labels, preset, profileId, readInputs, restore, samplePad, switchInputs,
    type Control, type Profile } from "./gamepads.js";

interface Settings {
    desired: string[];
    modes: PadMode[];
    profiles: Record<string, Profile>;
}

interface Device {
    id: string;
    pad: Gamepad;
    inputs: string[];
    profile: Profile;
}

function settings(): Settings {
    try {
        const data = JSON.parse(load("gamepads"));
        if (Array.isArray(data.desired) && data.desired.length === 2 &&
            data.desired.every((id: unknown) => typeof id === "string") &&
            data.profiles && typeof data.profiles === "object" && !Array.isArray(data.profiles)) {
            // The selected hardware persists. A DualShock powers up in digital mode.
            data.modes = [0, 1].map(i => data.modes?.[i] === "digital" ? "digital" : "dualshock");
            return data;
        }
    } catch { /* No settings yet or invalid JSON. */ }
    return { modes: ["dualshock", "dualshock"], desired: ["", ""], profiles: {} };
}

function text(node: Node, value: string) {
    if (node.textContent !== value) node.textContent = value;
}

export function setupGamepads(output: (one: Sample, two: Sample) => void) {
    const dialog = element<HTMLDialogElement>("pad-dialog");
    const port = element<HTMLSelectElement>("pad-player");
    const select = element<HTMLSelectElement>("pad-select");
    const mode = element<HTMLSelectElement>("pad-mode");
    const tabs = element("pad-tabs");
    const stickTab = element<HTMLButtonElement>("stick-tab");
    const buttonTab = element<HTMLButtonElement>("button-tab");
    const editor = setupStickEditor();
    let editingSticks = false;
    const layout = element<HTMLSelectElement>("pad-layout");
    const startTest = element<HTMLButtonElement>("pad-test");
    const reset = element<HTMLButtonElement>("pad-defaults");
    const grid = element("bindings");
    const results = element("test-results");
    const help = element("pad-help");
    const status = element("gamepad");
    const buttons = new Map<Control, HTMLButtonElement>();
    const blocked = new Map<string, number>();
    let current = settings();
    let draft: Settings;
    let ports: string[] = [];
    let priorPorts: string[] = [];
    let active: Device | undefined;
    let capture: Control | undefined;
    let test: ButtonTest | undefined;
    let frame = 0;
    let optionsKey = "";
    let warning = "";

    function showTest(next?: ButtonTest) {
        test = next;
        capture = undefined;
        text(element("pad-heading"), test ? "Button test" : "Gamepad setup");
        element("pad-options").hidden = element("pad-actions").hidden = !!test;
        element("button-test").hidden = !test;
        if (test) {
            results.replaceChildren(...test.keys.map(name => {
                const cell = document.createElement("div");
                cell.append(labels[name], document.createElement("small"));
                return cell;
            }));
            element("test-cancel").focus();
        } else if (dialog.open) startTest.focus();
    }

    function displayTest(trial: ButtonTest, inputs: string[]) {
        trial.sample(inputs);
        const step = trial.results.length;
        trial.keys.forEach((_, i) => {
            const cell = results.children[i];
            if (i === step) cell.setAttribute("aria-current", "step");
            else cell.removeAttribute("aria-current");
            text(cell.lastChild!, i < step ? trial.results[i] || "Skip" : i === step ? "Press" : "—");
        });
        element<HTMLButtonElement>("test-back").disabled = !step;
        element("test-skip").hidden = !trial.current;
        element("test-apply").hidden = !!trial.current || trial.waiting;
        if (trial.waiting) text(help, "Release the controls to continue.");
        else if (trial.current) text(help, (trial.warning || (step + 1) + " of " + trial.keys.length) + " · Press " + labels[trial.current] + ".");
        else text(help, "Review the results. Skipped controls keep any unused assignments.");
    }

    function monitor(devices: Device[], selected: Device | undefined, message: string) {
        const player = Number(port.value);
        const pinned = draft.desired[player];
        const original = draft.modes[player] === "digital";
        if (mode.value !== draft.modes[player]) mode.value = draft.modes[player];
        const key = JSON.stringify([player, pinned, ...devices.map(d => [d.id, d.pad.index])]);
        if (key !== optionsKey) {
            optionsKey = key;
            select.replaceChildren(new Option("Automatic · first available", ""));
            for (const { pad, id } of devices) {
                select.add(new Option((pad.index + 1) + " · " + pad.id.split(" (")[0] + " · " + (pad.mapping || "raw"), id));
            }
            if (pinned && !devices.some(d => d.id === pinned)) select.add(new Option("Selected pad disconnected", pinned));
            select.value = pinned;
        }
        const last = active;
        active = selected;
        if (last?.id !== active?.id || last?.pad.index !== active?.pad.index) {
            capture = undefined;
            if (test) {
                showTest();
                warning = "Controller changed. The test ended without saving.";
            }
        }
        const raw = active?.inputs ?? [];
        text(element("pad-name"), active?.pad.id || "No controller detected");
        text(element("pad-signal"), raw.length ? raw.map(c => (c[0] === "B" ? "Button " : "Axis ") +
            c.slice(1)).join(" + ") : active ? "Waiting for input" : "No input");
        const sticks = editingSticks && !original && !!active && !test;
        tabs.hidden = !active || !!test || original;
        stickTab.setAttribute("aria-pressed", String(sticks));
        buttonTab.setAttribute("aria-pressed", String(!sticks));
        element("face-layout").hidden = sticks || !active;
        editor(sticks ? active?.pad : undefined, sticks ? active?.profile.sticks : undefined);
        startTest.disabled = reset.disabled = layout.disabled = !active;
        startTest.hidden = sticks;
        text(reset, sticks ? "Reset sticks" : "Reset buttons");
        grid.hidden = !active || !!test || sticks;
        help.hidden = sticks;
        if (sticks) return;
        if (!active) {
            text(help, message || warning || "Connect a pad and press a button. Choose a controller to pin it to this port.");
            return;
        }
        const profile = active.profile;
        const inputs = switchInputs(draft.modes[player], profile, raw);
        if (test) return displayTest(test, inputs);
        if (capture) {
            const pressed = inputs.filter(c => !last?.inputs.includes(c));
            if (pressed.length === 1) {
                bind(profile.map, capture, pressed[0]);
                profile.layout = "custom";
                capture = undefined;
            }
        }
        if (layout.value !== profile.layout) layout.value = profile.layout;
        text(help, capture ? "Press an input for " + labels[capture] + ". Choose the same slot to cancel." :
            warning || "Choose a button to remap. Apply saves both players’ settings.");
        for (const [name, button] of buttons) {
            button.hidden = original && (name === "l3" || name === "r3");
            const codes = switchInputs(draft.modes[player], profile, profile.map[name]);
            button.classList.toggle("held", codes.some(code => inputs.includes(code)));
            const listening = String(name === capture);
            if (button.getAttribute("aria-pressed") !== listening) button.setAttribute("aria-pressed", listening);
            text(button.lastChild!, name === capture ? "Press…" : codes.join(" / ") || "Assign");
        }
    }

    // Browsers may give two identical pads the same ID. Retain their slots while connected.
    const connected = new Map<number, string>();
    const feedback = [new Feedback(), new Feedback()];
    const assigned: (Gamepad | undefined)[] = [];
    // A slice can outlive a mode change or a controller being reassigned.
    // Its reply belongs only to the ports that supplied those samples.
    const changedPort = [false, false];
    function beginSlice() { changedPort.fill(false); }
    function silence() { for (const motor of feedback) motor.stop(); }
    function update() {
        cancelAnimationFrame(frame);
        let pads: Gamepad[] = [], message = "";
        try {
            if (!navigator.getGamepads) message = "Gamepads need a supported browser on localhost, HTTPS or a local file.";
            else pads = Array.from(navigator.getGamepads()).filter((p): p is Gamepad => !!p?.connected);
        } catch { message = "The browser has blocked gamepad access."; }

        for (const index of connected.keys()) {
            if (!pads.some(p => p.index === index)) {
                blocked.delete(connected.get(index)!);
                connected.delete(index);
            }
        }
        const config = dialog.open ? draft : current;
        const devices = pads.map(pad => {
            const prefix = profileId(pad) + "|";
            let id = connected.get(pad.index);
            if (!id?.startsWith(prefix)) {
                let slot = 1;
                while ([...connected.values()].includes(prefix + slot)) slot++;
                id = prefix + slot;
                connected.set(pad.index, id);
                current.profiles[id] = restore(pad, current.profiles[id]);
                if (dialog.open) draft.profiles[id] = restore(pad, draft.profiles[id]);
            }
            const profile = config.profiles[id] ??= preset(pad);
            return { pad, id, inputs: readInputs(pad), profile };
        });
        ports = assignPorts(devices.map(d => d.id), config.desired, ports);
        text(status, ports.map((id, i) => id ? "P" + (i + 1) : "").filter(Boolean).join(" + ")
            || (message ? "Unavailable" : "Not connected"));
        if (dialog.open) monitor(devices, devices.find(d => d.id === ports[Number(port.value)]), message);
        const paused = document.hidden || !document.hasFocus() || !!document.querySelector("dialog[open]");
        function readPort(i: number): Sample {
            const mode = config.modes[i];
            const device = devices.find(d => d.id === ports[i]);
            const pad = paused ? undefined : device?.pad;
            if (assigned[i]?.index !== pad?.index || assigned[i]?.id !== pad?.id) {
                changedPort[i] = true;
                feedback[i].stop();
            }
            assigned[i] = pad;
            if (device) {
                const sample = samplePad(mode, device.profile, device.pad, device.inputs);
                // Gate only switches held during setup until their individual
                // release. A drifting stick must never lock out the whole pad.
                const held = paused ? sample.mask : (blocked.get(device.id) ?? 0) & sample.mask;
                if (held) blocked.set(device.id, held);
                else blocked.delete(device.id);
                if (!paused) {
                    sample.mask &= ~held;
                    return sample;
                }
            }
            // Keep draft mode changes private until Apply.
            return { mode: current.modes[i], mask: 0, axes: centered };
        }
        output(readPort(0), readPort(1));
        if ((pads.length || dialog.open) && document.hasFocus() && !document.hidden) frame = requestAnimationFrame(update);
    }

    for (const name of controls) {
        const button = document.createElement("button");
        button.dataset.bind = name;
        button.append(labels[name], document.createElement("small"));
        button.onclick = () => { capture = capture === name ? undefined : name; update(); };
        buttons.set(name, button);
        grid.append(button);
    }
    element("pad-setup").onclick = () => {
        draft = structuredClone(current);
        editingSticks = false;
        priorPorts = ports;
        warning = "";
        optionsKey = "";
        dialog.showModal();
        update();
    };
    function showSticks(show: boolean) {
        editingSticks = show;
        capture = undefined;
        warning = "";
        update();
    }
    stickTab.onclick = () => showSticks(true);
    buttonTab.onclick = () => showSticks(false);
    mode.onchange = () => {
        draft.modes[Number(port.value)] = mode.value as PadMode;
        showSticks(editingSticks && mode.value !== "digital");
    };
    port.onchange = () => { capture = undefined; warning = ""; update(); };
    select.onchange = () => {
        const i = Number(port.value);
        if (select.value && draft.desired[1 - i] === select.value) draft.desired[1 - i] = draft.desired[i];
        draft.desired[i] = select.value;
        warning = "";
        update();
    };
    function useDefault(swapped: boolean) {
        if (!active) return;
        const defaults = preset(active.pad, swapped ? "swapped" : "position");
        defaults.sticks = active.profile.sticks;
        draft.profiles[active.id] = defaults;
        capture = undefined;
        warning = "";
        update();
    }
    layout.onchange = () => useDefault(layout.value === "swapped");
    reset.onclick = () => {
        if (!active) return;
        if (!editingSticks) return useDefault(false);
        active.profile.sticks = preset(active.pad).sticks;
        update();
    };
    startTest.onclick = () => {
        if (!active) return;
        const selected = draft.modes[Number(port.value)];
        const inputs = switchInputs(selected, active.profile, active.inputs);
        showTest(new ButtonTest(inputs, selected === "digital" ? digitalControls : controls));
        update();
    };
    element("test-back").onclick = () => {
        if (!test) return;
        test.results.pop();
        test.warning = "";
        test.waiting = true;
        update();
    };
    element("test-skip").onclick = () => {
        if (!test?.current) return;
        test.results.push("");
        test.warning = "";
        test.waiting = true;
        update();
    };
    element("test-cancel").onclick = () => { showTest(); update(); };
    element("test-apply").onclick = () => {
        if (!test || !active) return;
        draft.profiles[active.id] = { ...active.profile, layout: "custom", map: test.mapping(active.profile.map) };
        showTest();
        update();
    };
    element("pad-cancel").onclick = () => dialog.close();
    element("pad-apply").onclick = () => {
        changedPort.fill(true);
        current = draft;
        priorPorts = ports;
        save("gamepads", JSON.stringify(current));
        dialog.close();
    };
    dialog.onclose = () => {
        if (dialog.open) return;
        showTest();
        active = undefined;
        ports = priorPorts;
        update();
    };
    window.addEventListener("blur", () => {
        silence();
        if (test) showTest();
        capture = undefined;
        cancelAnimationFrame(frame);
        const idle = (mode: PadMode): Sample => ({ mode, mask: 0, axes: centered });
        output(idle(current.modes[0]), idle(current.modes[1]));
    });
    for (const type of ["focus", "gamepadconnected", "gamepaddisconnected"]) window.addEventListener(type, update);
    document.addEventListener("visibilitychange", update);
    update();
    function toggle() {
        if (dialog.open || current.modes[0] === "digital") return;
        changedPort[0] = true;
        current.modes[0] = current.modes[0] === "analog" ? "dualshock" : "analog";
        update();
    }
    function sync(pads: readonly PadFeedback[], rumble: boolean, restoring = false) {
        let changed = false;
        for (const [i, pad] of pads.entries()) {
            if (!restoring && changedPort[i]) continue;
            const follow = restoring || (current.modes[i] !== "digital" && pad.type === "dualshock");
            if (follow && current.modes[i] !== pad.mode) {
                current.modes[i] = pad.mode;
                changed = true;
            }
            feedback[i].update(rumble ? assigned[i] : undefined, pad.small, pad.large, performance.now());
        }
        if (changed) update();
    }
    return { toggle, beginSlice, sync, silence };
}
