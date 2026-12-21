import { chime } from "./chime.js";
import { element, load, save } from "./dom.js";
import { sampleClocks, sampleRate } from "./spu.js";

const blockSize = 1024;

// Keep one sample rate across consecutive SPU blocks. The browser can
// convert the mixed stream to the device rate after the blocks meet.
function speakerContext() {
    try {
        return new AudioContext({ sampleRate });
    } catch (error) {
        if (!(error instanceof TypeError || (error instanceof DOMException && error.name === "NotSupportedError"))) {
            throw error;
        }
        return new AudioContext();
    }
}

// The six-buffer queue never supplies a tick to the machine.
export class SpeakerQueue {
    private readonly playing = new Map<AudioBufferSourceNode, { clock: number, start: number, count: number }>();
    private deadline = 0;
    private nextClock?: number;
    private waiting?: () => void;

    constructor(private readonly context: AudioContext, private readonly target: AudioNode,
        private readonly refill: () => void) {}

    get full() { return this.playing.size >= 6; }
    get empty() { return !this.playing.size; }

    // The player has one outstanding slice at most. Wait for a real
    // buffer completion instead of polling a full queue on a timer.
    whenSpace(resume: () => void) {
        if (this.full) this.waiting = resume;
        else resume();
    }

    submit(clock: number, frames: Int16Array) {
        if (this.full) return false;
        const count = frames.length / 2;
        if (!Number.isInteger(count) || count < 1 || count > blockSize ||
            !Number.isSafeInteger(clock) || clock < 0 || clock % sampleClocks) {
            throw new RangeError("Invalid stereo block");
        }
        if (this.nextClock !== undefined && clock !== this.nextClock) {
            throw new Error("Noncontiguous SPU timestamps");
        }
        const context = this.context, buffer = context.createBuffer(2, count, sampleRate);
        const l = buffer.getChannelData(0), r = buffer.getChannelData(1);
        for (let i = 0; i < count; i++) {
            l[i] = frames[2 * i] / 32768;
            r[i] = frames[2 * i + 1] / 32768;
        }
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(this.target);
        // Reserve two playback slices only at startup or after an underrun.
        const start = this.deadline > context.currentTime ? this.deadline : context.currentTime + 2 / 60;
        source.onended = () => {
            if (!this.playing.delete(source)) return;
            source.disconnect();
            const resume = this.waiting;
            this.waiting = undefined;
            this.refill();
            resume?.();
        };
        source.start(start);
        this.playing.set(source, { clock, start, count });
        this.deadline = start + count / sampleRate;
        this.nextClock = clock + count * sampleClocks;
        return true;
    }

    // Return the first unplayed guest timestamp so a paused fixture can
    // resume without replaying completed blocks or waiting on stale nodes.
    clear() {
        this.waiting = undefined;
        let resume = this.nextClock;
        const now = this.context.currentTime;
        for (const [source, { start, count, clock }] of this.playing) {
            const played = Math.max(0, Math.floor((now - start) * sampleRate));
            if (played < count) resume = Math.min(resume!, clock + played * sampleClocks);
            source.onended = null;
            source.stop();
            source.disconnect();
        }
        this.playing.clear();
        this.nextClock = undefined;
        this.deadline = 0;
        return resume;
    }
}

export function setupAudio(report: (message: string) => void) {
    const volume = element<HTMLInputElement>("volume"), mute = element("mute");
    const test = element<HTMLButtonElement>("sound-test"), pause = element<HTMLButtonElement>("pause-btn");
    let context: AudioContext | undefined, gain: GainNode | undefined, queue: SpeakerQueue | undefined;
    let muted = load("mute") === "true";
    let clip: ReturnType<typeof chime> | undefined;
    let player: ((pause: boolean) => void) | undefined;
    let generation = 0, cursor = 0, paused = false;
    volume.value = load("volume") || "50";

    function controls() {
        if (gain) gain.gain.value = muted ? 0 : volume.valueAsNumber / 100;
        const level = volume.value + "%";
        volume.style.setProperty("--level", level);
        element("volume-level").textContent = level;
        mute.setAttribute("aria-pressed", String(muted));
        mute.title = mute.ariaLabel = muted ? "Unmute" : "Mute";
    }
    volume.oninput = () => {
        muted = false;
        save("mute", "false");
        save("volume", volume.value);
        controls();
    };
    mute.onclick = () => {
        muted = !muted;
        save("mute", String(muted));
        controls();
    };
    controls();

    function setPaused(value: boolean) {
        paused = value;
        pause.querySelector("span")!.textContent = paused ? "Resume" : "Pause";
        pause.querySelector("path")!.setAttribute("d", paused ? "M7 5l11 7-11 7z" : "M8 5v14M16 5v14");
    }

    function stop() {
        generation++;
        queue?.clear();
        player = undefined;
        clip = undefined;
        cursor = 0;
        setPaused(false);
        pause.disabled = true;
        test.disabled = false;
        test.textContent = "Test";
    }

    function fill() {
        if (!clip || !queue || paused) return;
        while (!queue.full && cursor < clip.frames.length) {
            const block = clip.frames.subarray(cursor, cursor + blockSize * 2);
            queue.submit(clip.clock + (cursor / 2) * sampleClocks, block);
            cursor += block.length;
        }
        if (queue.empty) stop();
    }

    pause.onclick = () => {
        if (player) {
            setPaused(!paused);
            if (paused) queue?.clear();
            else void context?.resume().catch(() => {});
            player(paused);
            return;
        }
        if (!clip || !queue) return;
        if (paused) {
            setPaused(false);
            fill();
        } else {
            const next = queue.clear();
            if (next !== undefined) cursor = 2 * ((next - clip.clock) / sampleClocks);
            setPaused(true);
        }
    };

    async function unlock() {
        context ??= speakerContext();
        await context.resume();
        if (!gain) {
            gain = context.createGain();
            gain.connect(context.destination);
            queue = new SpeakerQueue(context, gain, fill);
        }
        controls();
    }

    test.onclick = async () => {
        const id = ++generation;
        test.disabled = true;
        test.textContent = "…";
        try {
            await unlock();
            if (id !== generation) return;
            if (muted) mute.click();
            controls();
            clip = chime();
            pause.disabled = false;
            fill();
        } catch {
            if (id !== generation) return;
            stop();
            report("Sound test unavailable. Check audio permissions for this page.");
        }
    };
    function suspend() {
        if (!player) stop();
        else if (!paused) pause.click();
    }
    // File dialogs can blur the window. Resume only the session that
    // opened the picker, and only if it was playing at the time.
    function pauseForPicker() {
        if (!player || paused) return;
        const current = player;
        suspend();
        return () => {
            if (current === player && paused && !document.hidden && !document.querySelector("dialog[open]")) {
                pause.click();
            }
        };
    }
    // Keep Resume unavailable while a machine or storage operation is
    // pending. An old operation must never unlock a replacement session.
    function holdPause(autoResume: boolean) {
        const current = player;
        const resume = autoResume ? pauseForPicker() : undefined;
        suspend();
        pause.disabled = true;
        return () => {
            if (!current || current !== player) return;
            pause.disabled = false;
            resume?.();
        };
    }
    window.addEventListener("pagehide", suspend);
    document.addEventListener("visibilitychange", () => { if (document.hidden) suspend(); });
    return {
        stop, unlock, pauseForPicker, holdPause,
        play(onPause: (paused: boolean) => void) {
            stop();
            player = onPause;
            test.disabled = true;
            pause.disabled = false;
            return context?.state === "running" ? queue : undefined;
        },
        suspend
    };
}
