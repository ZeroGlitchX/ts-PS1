import type { setupAudio } from "./audio.js";
import { runBoot, type BootPath } from "./boot.js";
import { element, load, save } from "./dom.js";
import type { setupInput } from "./input.js";
import type { Machine } from "./machine.js";
import { sampleClocks, sampleRate } from "./spu.js";

export type AudioControls = ReturnType<typeof setupAudio>;
export type Inputs = ReturnType<typeof setupInput>;

// Count actual presentations. A slice may finish zero, one or several fields.
export function playbackRate(start: number, startTick: number) {
    let updates = 0;
    return (now: number, tick: number, presented: boolean) => {
        if (presented) updates++;
        const elapsed = now - start;
        if (elapsed < 1000) return;
        const fps = updates * 1000 / elapsed;
        const guestMs = (tick - startTick) * 1000 / (sampleRate * sampleClocks);
        updates = 0;
        start = now;
        startTick = tick;
        return fps.toFixed(1) + " FPS · " + Math.round(100 * guestMs / elapsed) + "%";
    };
}

export function setupMeter() {
    const button = element("show-rate"), label = element("playback-rate");
    let enabled = load("show-rate") === "true";
    let sample: ReturnType<typeof playbackRate> | undefined;
    function reset() {
        sample = undefined;
        label.hidden = true;
    }
    button.setAttribute("aria-pressed", String(enabled));
    button.onclick = () => {
        enabled = !enabled;
        button.setAttribute("aria-pressed", String(enabled));
        save("show-rate", String(enabled));
        reset();
    };
    function update(now: number, tick: number, presented: boolean) {
        if (!enabled) return;
        if (!sample) {
            sample = playbackRate(now, tick);
            return;
        }
        const text = sample(now, tick, presented);
        if (text) {
            label.textContent = text;
            label.hidden = false;
        }
    }
    return { update, reset };
}

// Bound each trip through the event loop to 1/60 second of guest time.
// A host file read can suspend a slice, but never authorizes a second one.
export function play(machine: Machine, path: BootPath, input: Inputs, audio: AudioControls, rumble: boolean,
    meter: ReturnType<typeof setupMeter>, present: () => void,
    report: (message: string) => void, end: (reason: string) => void) {
    const pairs = sampleRate / 60;
    const pcm = new Int16Array(pairs * 2);
    let count = 0, firstClock = 0, lastField = 0;
    let deadline = performance.now(), timer = 0;
    let paused = false, closed = false, running = false;
    let settled: (() => void) | undefined;
    const pads = machine.sio.pads;
    const channel = new MessageChannel();
    function schedule() {
        if (closed || paused) return;
        const delay = deadline - performance.now();
        if (delay > 1) timer = window.setTimeout(step, delay);
        else channel.port2.postMessage(0);
    }
    function status() {
        report((paused ? "Paused" : "Playing") + " · " + machine.gpu.scan.fields + " fields" +
            (queue ? "" : " · Audio unavailable"));
    }
    const queue = audio.play(value => {
        paused = value;
        meter.reset();
        if (paused) {
            window.clearTimeout(timer);
            input.silence();
        } else {
            deadline = performance.now();
            if (!running) schedule();
        }
        status();
    });
    machine.spu.output = (clock, l, r) => {
        if (!count) firstClock = clock;
        pcm[count++] = l;
        pcm[count++] = r;
    };

    async function step() {
        if (closed || paused || running) return;
        if (queue?.full) {
            timer = window.setTimeout(step, 4);
            return;
        }
        running = true;
        count = 0;
        try {
            input.sample(pads);
            const result = await runBoot(machine, path, pairs * sampleClocks, { batchPolls: true });
            if (closed) return;
            if (result.reason) return end(result.reason);
            if (paused) return;
            if (count) queue?.submit(firstClock, pcm.subarray(0, count));
            input.sync(pads, rumble);
            const presented = result.fields !== lastField;
            if (presented) {
                present();
                lastField = result.fields;
                if (lastField === 1 || lastField % 30 === 0) status();
            }
            // Let a cheap slice recover one late submission. Discard any
            // larger backlog and always return to the browser between slices.
            const interval = 1000 / 60;
            const now = performance.now();
            meter.update(now, machine.tick, presented);
            deadline = Math.max(now - interval, deadline + interval);
        } catch (error) {
            if (!closed) end(error instanceof Error ? error.message : "Playback stopped.");
        } finally {
            running = false;
            settled?.();
            settled = undefined;
            schedule();
        }
    }

    function suspend() { audio.suspend(); }
    const dialogs = document.querySelectorAll("dialog");
    for (const dialog of dialogs) dialog.addEventListener("beforetoggle", suspend);
    window.addEventListener("blur", suspend);
    channel.port1.onmessage = step;
    status();
    schedule();
    async function freeze() {
        suspend();
        if (running) await new Promise<void>(resolve => { settled = resolve; });
        if (!paused || closed) throw new Error("Playback changed. Please retry.");
    }
    function stop() {
        closed = true;
        meter.reset();
        channel.port1.close();
        channel.port2.close();
        window.clearTimeout(timer);
        window.removeEventListener("blur", suspend);
        for (const dialog of dialogs) dialog.removeEventListener("beforetoggle", suspend);
        machine.spu.output = undefined;
        input.silence();
        audio.stop();
    }
    return { stop, freeze };
}
