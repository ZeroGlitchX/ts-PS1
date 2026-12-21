import { runBoot } from "./boot.js";
import { setupBios } from "./bios.js";
import { romSize } from "./bus.js";
import { element, load, save } from "./dom.js";
import { fieldRenderer } from "./fieldRenderer.js";
import { workerPlayback } from "./displayClient.js";
import { MachineRunner, startProgram, type Program, type Runner } from "./machineRunner.js";
import type { Machine } from "./machine.js";
import type { DiscImage } from "./disc.js";
import { play, setupMeter, type AudioControls, type Inputs } from "./player.js";
import { setupProgress } from "./progress.js";
import { crc32 } from "./state.js";

export function setupBoot(canvas: HTMLCanvasElement, art: HTMLImageElement, audio: AudioControls, input: Inputs,
    report: (message?: string) => void) {
    const dialog = element<HTMLDialogElement>("boot-dialog");
    const button = element<HTMLButtonElement>("boot-btn");
    const label = button.querySelector("span")!, icon = button.querySelector("path")!;
    const bootIcon = icon.getAttribute("d")!;
    const loadLabel = element("disc-action");
    const eject = element("eject");
    function showStop(playing: boolean) {
        label.textContent = playing ? "Stop" : "Boot";
        icon.setAttribute("d", playing ? "M5 5h14v14H5z" : bootIcon);
        if (playing) button.removeAttribute("aria-haspopup");
        else button.setAttribute("aria-haspopup", "dialog");
        loadLabel.textContent = playing ? (disc ? "Change disc" : "Insert disc") : "Load disc";
        element("info-status").hidden = playing || !!disc;
        eject.title = playing ? "Open the lid without stopping the game" : "Eject disc";
    }
    const direct = element<HTMLButtonElement>("boot-direct");
    const continuous = element<HTMLInputElement>("continuous"), vibrate = element<HTMLInputElement>("vibrate");
    const useWorker = element<HTMLInputElement>("worker-display");
    useWorker.checked = load("worker-display") === "true";
    useWorker.onchange = () => save("worker-display", String(useWorker.checked));
    function settings() {
        vibrate.disabled = useWorker.disabled = !continuous.checked;
    }
    continuous.onchange = settings;
    settings();
    const status = element("advisory"), overlay = element("open-screen");
    const context = canvas.getContext("2d")!;
    const description = canvas.ariaLabel;
    let disc: DiscImage | undefined, active: Runner | undefined;
    let generation = 0;
    let stopPlayer: (() => void) | undefined;
    const draw = fieldRenderer(context);
    let starting: ReturnType<typeof workerPlayback> | undefined;
    let playbackPath = "", playbackStatus = "";
    const progress = setupProgress();
    const meter = setupMeter();

    function standby() {
        canvas.width = 320;
        canvas.height = 240;
        canvas.ariaLabel = description;
        overlay.hidden = false;
        if (art.naturalWidth) context.drawImage(art, 0, 0);
    }

    function showCheck(machine: Machine) {
        const scan = machine.gpu.scan, field = scan.last;
        // Scanout has already blanked disabled lines. The live display
        // register may have changed again since this field completed.
        if (!field || scan.disabled || !field.width || !field.height) {
            standby();
            return;
        }
        overlay.hidden = true;
        canvas.ariaLabel = "Last PlayStation startup frame";
        draw(field, scan.opposite?.pixels);
    }

    function playbackMessage(text: string) {
        playbackStatus = text;
        status.textContent = text + playbackPath;
    }

    function fallback() {
        playbackPath = " · Main playback (fallback)";
        playbackMessage(playbackStatus);
    }

    async function boot(kind: "firmware" | "disc" | "exe", source?: File | number) {
        const id = ++generation, selected = disc;
        const stale = () => id !== generation;
        const playing = continuous.checked;
        const unlocked = playing ? audio.unlock().catch(() => {}) : undefined;
        dialog.close();
        button.disabled = true;
        try {
            let program: Program;
            let profile: string = kind;
            if (kind === "disc") {
                if (!selected) throw new Error("Choose a disc first.");
                program = { kind };
            } else {
                let bytes: Uint8Array;
                if (typeof source === "number") bytes = await progress.store.bios(source);
                else {
                    if (!source || (kind === "firmware" ? source.size !== romSize : source.size > 0x200800)) {
                        throw new Error(kind === "firmware" ? "Choose a 512 KiB raw PlayStation BIOS dump." :
                            "Executable is too large for main RAM.");
                    }
                    bytes = new Uint8Array(await source.arrayBuffer());
                }
                profile += "/" + crc32(bytes);
                program = { kind, bytes };
            }
            await unlocked;
            if (playing) await progress.ready;
            if (stale()) return;
            const path = kind === "firmware" ? "firmware" : "direct";
            const label = kind === "firmware" ? "BIOS reset" : "Direct entry";
            function end(reason: string) {
                if (!active) return;
                finish();
                standby();
                status.textContent = label + " · " + reason;
            }
            let runner: Runner | undefined;
            if (playing && useWorker.checked) {
                status.hidden = false;
                status.textContent = "Checking worker playback…";
                starting = workerPlayback(canvas, draw, progress.store, program, selected, fallback, end);
                runner = await starting.start();
                if (stale()) return;
                starting = undefined;
                playbackPath = runner ? " · Worker playback" : " · Main playback (fallback)";
            }
            if (playing && !runner) {
                const game = await startProgram(program, selected);
                if (stale()) return;
                progress.store.attach(game);
                const local = new MachineRunner(game, path, draw);
                local.present();
                runner = local;
            }
            audio.stop();
            report();
            status.hidden = false;
            if (runner) {
                active = runner;
                overlay.hidden = true;
                canvas.ariaLabel = "PlayStation display";
                showStop(true);
                const player = play(runner, input, audio, vibrate.checked, meter, playbackMessage, end);
                stopPlayer = player.stop;
                progress.setSession({
                    disc, boot: profile, freeze: player.freeze, stop: stopGame,
                    mount: image => runner.mount(image),
                    save: key => runner.save(key),
                    async restore(key, state) {
                        await player.restore(key, state);
                        if (active === runner) generation++;
                    }
                });
                return;
            }
            const machine = await startProgram(program, selected);
            if (stale()) return;
            status.textContent = label + " in progress…";
            const result = await runBoot(machine, path,
                kind === "firmware" ? 33868800 : 1700000, { cancelled: stale,
                    yieldHost: () => new Promise(done => setTimeout(done, 0)) });
            if (stale()) return;
            showCheck(machine);
            status.textContent = label + " · " + (result.reason ?? ("Check complete · PC " + result.pc +
                " · " + result.fields + " fields")) + (result.post === undefined ? "" : " · POST " + result.post);
        } catch (error) {
            if (!stale()) {
                if (active || starting || playbackPath) {
                    finish();
                    standby();
                    status.textContent = "Startup stopped.";
                }
                report(error instanceof Error ? error.message : "Could not start this program.");
            }
        } finally {
            if (!stale()) button.disabled = false;
        }
    }

    function finish() {
        if (stopPlayer) generation++;
        progress.setSession();
        starting?.close();
        starting = undefined;
        if (stopPlayer) stopPlayer();
        else active?.close();
        stopPlayer = undefined;
        playbackStatus = playbackPath = "";
        showStop(false);
        active = undefined;
    }
    function stopGame() {
        finish();
        standby();
        status.textContent = "Stopped.";
    }
    const bios = setupBios(progress.store, progress.ready, source => void boot("firmware", source));
    button.onclick = () => {
        if (stopPlayer) return stopGame();
        dialog.showModal();
        bios.refresh();
    };
    direct.onclick = () => void boot("disc");
    const exe = element<HTMLInputElement>("exe-file");
    element("boot-exe").onclick = () => exe.click();
    exe.onchange = () => {
        const file = exe.files?.[0];
        exe.value = "";
        if (file) void boot("exe", file);
    };

    async function changeDisc(image?: DiscImage) {
        const playing = !!stopPlayer;
        if (playing && active) {
            const session = active;
            await progress.changeDisc(image);
            if (active !== session) return;
        } else {
            generation++;
            finish();
            audio.stop();
            standby();
        }
        disc = image;
        showStop(playing);
        button.disabled = false;
        direct.disabled = !image;
        element("boot-disc-name").textContent = image ? image.info.volume || image.info.name : "Load a disc first.";
        return playing;
    }
    void changeDisc();
    return { changeDisc, get generation() { return generation; } };
}
