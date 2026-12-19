import { element } from "./dom.js";
import { assignAxis, setCenters, stickAxes, type Calibration } from "./sticks.js";

// This editor operates on the setup dialog's draft. It can show calibrated
// coordinates even while the emulated controller is still in digital mode.
export function setupStickEditor() {
    const pane = element("stick-editor");
    const center = element<HTMLButtonElement>("center-sticks");
    const rumble = element<HTMLButtonElement>("try-rumble");
    const status = element("stick-status");
    const fields = Array.from(pane.querySelectorAll<HTMLElement>(".stick-field"));
    const axes = Array.from(pane.querySelectorAll<HTMLSelectElement>(".axis-picker"));
    const invert = Array.from(pane.querySelectorAll<HTMLInputElement>(".invert"));
    const zones = Array.from(pane.querySelectorAll<HTMLInputElement>(".dead-zone"));
    const values = Array.from(pane.querySelectorAll<HTMLElement>(".axis-value"));
    let pad: Gamepad | undefined;
    let draft: Calibration | undefined;

    function refresh() {
        if (!draft || !pad) return;
        const config = draft;
        axes.forEach((select, i) => {
            select.value = String(config.axes[i].source);
            invert[i].checked = config.axes[i].invert;
        });
        zones.forEach((input, i) => {
            input.value = String(config.deadZone[i]);
            fields[i].querySelector("output")!.textContent = input.value + "%";
        });
        center.disabled = !config.axes.some(a => a.source >= 0);
        rumble.disabled = !pad.vibrationActuator?.playEffect;
        rumble.title = rumble.disabled ? "This browser or device does not expose vibration." : "Send a short vibration";
        status.textContent = "Release both sticks before centering. Values range from 0 to 255.";
    }
    axes.forEach((select, i) => {
        select.onchange = () => {
            if (draft) assignAxis(draft, i, Number(select.value));
            refresh();
        };
        invert[i].onchange = () => {
            if (draft) draft.axes[i].invert = invert[i].checked;
        };
    });
    zones.forEach((input, i) => {
        input.oninput = () => {
            if (draft) draft.deadZone[i] = input.valueAsNumber;
            fields[i].querySelector("output")!.textContent = input.value + "%";
        };
    });
    center.onclick = () => {
        if (!draft || !pad) return;
        status.textContent = setCenters(draft, pad.axes) ? "Centers captured. Apply to keep this calibration." :
            "Check the assigned axes and release both sticks. Centers unchanged.";
    };
    rumble.onclick = async () => {
        if (!pad || !draft) return;
        const config = draft;
        try {
            const result = await pad.vibrationActuator.playEffect("dual-rumble",
                { duration: 220, strongMagnitude: .55, weakMagnitude: .35 });
            if (config === draft) status.textContent = result === "complete" ? "Vibration test sent." : "Vibration interrupted.";
        } catch {
            if (config === draft) status.textContent = "Vibration unavailable on this device.";
        }
    };

    return (device?: Gamepad, config?: Calibration) => {
        pad = device;
        pane.hidden = !config || !pad;
        if (!config || !pad) {
            draft = undefined;
            return;
        }
        if (config !== draft) {
            draft = config;
            for (const select of axes) {
                select.replaceChildren(new Option("Off", "-1"));
                pad.axes.forEach((_, i) => select.add(new Option("Axis " + i, String(i))));
            }
            refresh();
        }
        const data = stickAxes(config, pad.axes);
        fields.forEach((field, i) => {
            const x = data[2 * i], y = data[2 * i + 1];
            if (values[i].dataset.x === String(x) && values[i].dataset.y === String(y)) return;
            values[i].dataset.x = String(x);
            values[i].dataset.y = String(y);
            values[i].textContent = x + " / " + y;
            field.style.setProperty("--x", (x - 128) * .3 + "%");
            field.style.setProperty("--y", (y - 128) * .3 + "%");
        });
    };
}
