// Serialize player requests at slice boundaries. The original canvas stays usable for recovery.
import { discFiles } from "./browserDisc.js";
import { romSize } from "./bus.js";
import type { DiscImage } from "./disc.js";
import { recoveryProfile, type Command, type Notification, type Reply } from "./displayProtocol.js";
import { Machine } from "./machine.js";
import { MachineRunner, type Draw, type Program, type Runner } from "./machineRunner.js";
import { loadState } from "./state.js";
import type { ProgressStore } from "./storage.js";

// The builder embeds a classic worker in both offline entry points.
declare const DISPLAY_WORKER_SOURCE: string;

export function workerPlayback(original: HTMLCanvasElement, draw: Draw, store: ProgressStore, program: Program,
    disc: DiscImage | undefined, fallback: () => void, end: (reason: string) => void) {
    const screen = original.cloneNode(false) as HTMLCanvasElement;
    screen.ariaLabel = "PlayStation display";
    screen.dataset.presenter = "worker";
    let worker: Worker | undefined, local: MachineRunner | undefined;
    let pending: { resolve(reply: Reply): void; reject(error: Error): void } | undefined;
    let timer = 0, closed = false, ready = false, recovering = false;
    let tail = Promise.resolve();

    function disconnect() {
        window.clearTimeout(timer);
        worker?.terminate();
        worker = undefined;
        if (screen.parentNode) screen.replaceWith(original);
        pending?.reject(new Error("Worker stopped."));
        pending = undefined;
    }

    function close() {
        closed = true;
        disconnect();
        local?.close();
    }

    function fatal() {
        if (!closed) end("Worker stopped responding. Boot again and load a saved state.");
    }

    // Include disc changes in the same queue as steps and snapshots. In
    // particular, a new lid event cannot race a pending file read or save.
    function enqueue<T>(action: () => Promise<T>) {
        const next = tail.then(() => {
            if (closed) throw new Error("Playback stopped.");
            return action();
        });
        tail = next.then(() => {}, () => {});
        return next;
    }

    function call(command: Command, transfer: Transferable[] = []) {
        return new Promise<Reply>((resolve, reject) => {
            if (!worker || pending) throw new Error("Worker unavailable.");
            pending = { resolve, reject };
            timer = window.setTimeout(() => {
                disconnect();
                if (ready) fatal();
            }, command.type === "init" ? 2000 : 10000);
            try { worker.postMessage(command, transfer); }
            catch (error) {
                window.clearTimeout(timer);
                pending = undefined;
                reject(error);
            }
        });
    }

    // A responsive worker can hand the machine back exactly once if its
    // display fails. A dead worker cannot safely reconstruct unsaved play.
    function recover() {
        if (!worker || recovering) return;
        if (!ready) return disconnect();
        recovering = true;
        void enqueue(async () => {
            const reply = await call({ type: "recover" });
            if (reply.type !== "recovery") throw new Error("Recovery failed.");
            const base = new Machine(program.kind === "firmware" ? program.bytes : new Uint8Array(romSize));
            if (disc) base.cd.mount(disc, 0);
            store.attach(base);
            const game = loadState(base, recoveryProfile, reply.state);
            // Paired display history is intentionally outside v1 save states.
            const field = game.gpu.scan.last;
            if (field) field.weave = reply.weave;
            draw(field, reply.opposite);
            local = new MachineRunner(game, program.kind === "firmware" ? "firmware" : "direct", draw);
            disconnect();
            fallback();
        }).catch(fatal);
    }

    function receive({ data }: MessageEvent<Reply | Notification>) {
        if (!worker) return;
        if (data.type === "card") return store.writeFrame(data.port, data.offset, data.bytes);
        if (data.type === "lost") return recover();
        if (!pending) return;
        window.clearTimeout(timer);
        const request = pending;
        pending = undefined;
        if (data.type === "failed") request.reject(new Error(data.message));
        else request.resolve(data);
    }

    const runner: Runner = {
        step: (controls, pcm) => enqueue(async () => {
            if (local) return local.step(controls, pcm);
            const reply = await call({ type: "step", controls, pcm }, [pcm.buffer]);
            if (reply.type !== "slice") throw new Error("Expected a playback slice.");
            return reply.result;
        }),
        mount: image => enqueue(async () => {
            if (local) local.mount(image);
            else {
                const reply = await call({ type: "mount", files: discFiles(image) });
                if (reply.type !== "mounted") throw new Error("Worker could not mount disc.");
            }
            disc = image;
        }),
        save: profile => enqueue(async () => {
            if (local) return local.save(profile);
            const reply = await call({ type: "save", profile });
            if (reply.type !== "saved") throw new Error("Could not save state.");
            return reply.state;
        }),
        restore: (profile, state) => enqueue(async () => {
            if (local) return local.restore(profile, state);
            // Quick saves stay intact on the page for repeated loads.
            const reply = await call({ type: "restore", profile, state });
            if (reply.type !== "restored") throw new Error("Could not restore state.");
            return reply.position;
        }),
        close
    };

    async function start(): Promise<Runner | undefined> {
        try {
            const canvas = screen.transferControlToOffscreen();
            const url = URL.createObjectURL(new Blob([DISPLAY_WORKER_SOURCE], { type: "text/javascript" }));
            // WebKit may fetch the Blob after the Worker constructor returns.
            // Release it once the worker answers, or startup fails or is cancelled.
            try {
                worker = new Worker(url, { name: "ts-PS1 machine" });
                worker.onmessage = receive;
                worker.addEventListener("messageerror", recover);
                worker.onerror = event => { event.preventDefault(); recover(); };
                if ((await call({ type: "init", canvas }, [canvas])).type !== "ready") throw new Error();
            } finally {
                URL.revokeObjectURL(url);
            }
            const cards = [store.export(0), store.export(1)];
            const reply = await call({ type: "boot", program, files: discFiles(disc), cards });
            if (reply.type !== "booted" || closed) throw new Error();
            original.replaceWith(screen);
            ready = true;
            return runner;
        } catch {
            close();
            return undefined;
        }
    }

    return { start, close };
}
