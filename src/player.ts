import type { setupAudio } from "./audio.js";
import { pairs, type Runner } from "./machineRunner.js";
import { element, load, save } from "./dom.js";
import type { setupInput } from "./input.js";
import type { Snapshot } from "./state.js";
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
export function play(runner: Runner, input: Inputs, audio: AudioControls, rumble: boolean,
    meter: ReturnType<typeof setupMeter>, report: (message: string) => void, end: (reason: string) => void) {
    let pcm = new Int16Array(pairs * 2);
    let fields = 0;
    let deadline = performance.now(), timer = 0;
    let paused = false, closed = false, running = false;
    let posted = false, pauseCount = 0;
    let settled: (() => void) | undefined;
    const channel = new MessageChannel();
    function schedule() {
        if (closed || paused || running || posted || timer) return;
        const delay = deadline - performance.now();
        if (delay > 1) {
            timer = window.setTimeout(() => { timer = 0; void step(); }, delay);
        } else {
            posted = true;
            channel.port2.postMessage(0);
        }
    }
    function status() {
        report((paused ? "Paused" : "Playing") + " · " + fields + " fields" +
            (queue ? "" : " · Audio unavailable"));
    }
    const queue = audio.play(value => {
        paused = value;
        meter.reset();
        if (paused) {
            pauseCount++;
            window.clearTimeout(timer);
            timer = 0;
            input.silence();
        } else {
            deadline = performance.now();
            if (!running) schedule();
        }
        if (paused && running) report("Pausing…");
        else status();
    });

    async function step() {
        if (closed || paused || running) return;
        if (queue?.full) {
            queue.whenSpace(schedule);
            return;
        }
        running = true;
        const started = pauseCount;
        try {
            // One audio buffer travels out and back. Completing this request
            // also acknowledges the boundary for any pending pause or save.
            const result = await runner.step(input.sample(), pcm);
            if (closed) return;
            if (result.reason) return end(result.reason);
            pcm = result.pcm.length === pairs * 2 ? result.pcm : new Int16Array(pairs * 2);
            fields = result.fields;
            // Even a quick pause/resume invalidates sound and vibration
            // from the old slice. Keep the completed picture and clock.
            const interrupted = paused || started !== pauseCount;
            input.sync(result.pads, rumble && !interrupted);
            if (interrupted) return status();
            if (result.pcm.length) queue?.submit(result.clock, result.pcm);
            if (result.presented && (fields === 1 || fields % 30 === 0)) status();
            // Let a cheap slice recover one late submission. Discard any
            // larger backlog and always return to the browser between slices.
            const interval = 1000 / 60;
            const now = performance.now();
            meter.update(now, result.tick, result.presented);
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
    channel.port1.onmessage = () => { posted = false; void step(); };
    status();
    schedule();
    async function freeze(autoResume: boolean) {
        const release = audio.holdPause(autoResume);
        if (running) await new Promise<void>(resolve => { settled = resolve; });
        if (closed || !paused) {
            release();
            throw new Error("Playback changed. Please retry.");
        }
        return release;
    }
    async function restore(profile: string, state: Snapshot) {
        if (!paused || closed || running) throw new Error("Pause before loading.");
        const position = await runner.restore(profile, state);
        if (closed) return;
        fields = position.fields;
        input.sync(position.pads, false, true);
        status();
    }
    function stop() {
        closed = true;
        meter.reset();
        channel.port1.close();
        channel.port2.close();
        window.clearTimeout(timer);
        window.removeEventListener("blur", suspend);
        for (const dialog of dialogs) dialog.removeEventListener("beforetoggle", suspend);
        runner.close();
        input.silence();
        audio.stop();
    }
    return { stop, freeze, restore };
}
