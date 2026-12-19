import { directEntry, discEntry, firmwareReset, runBoot } from "./boot.js";
import { setupBios } from "./bios.js";
import { romSize } from "./bus.js";
import { element } from "./dom.js";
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
    vibrate.disabled = !continuous.checked;
    continuous.onchange = () => { vibrate.disabled = !continuous.checked; };
    const status = element("advisory"), overlay = element("open-screen");
    const context = canvas.getContext("2d")!;
    const description = canvas.ariaLabel;
    let disc: DiscImage | undefined, active: Machine | undefined;
    let generation = 0;
    let stopPlayer: (() => void) | undefined;
    let image: ImageData | undefined;
    const progress = setupProgress();
    const meter = setupMeter();

    function standby() {
        canvas.width = 320;
        canvas.height = 240;
        canvas.ariaLabel = description;
        overlay.hidden = false;
        if (art.naturalWidth) context.drawImage(art, 0, 0);
    }

    function present(machine: Machine) {
        const scan = machine.gpu.scan, field = scan.last;
        // Scanout has already blanked disabled lines. The live display
        // register may have changed again since this field completed.
        if (!stopPlayer && (!field || scan.disabled || !field.width || !field.height)) {
            standby();
            return;
        }
        overlay.hidden = true;
        canvas.ariaLabel = stopPlayer ? "PlayStation display" : "Last PlayStation startup frame";
        if (!field || !field.width || !field.height) {
            context.fillStyle = "#000";
            context.fillRect(0, 0, canvas.width, canvas.height);
            return;
        }
        const height = field.weave ? field.height * 2 : field.height;
        if (!image || image.width !== field.width || image.height !== height ||
            canvas.width !== field.width || canvas.height !== height) {
            canvas.width = field.width;
            canvas.height = height;
            image = context.createImageData(field.width, height);
        }
        // Weave adjacent fields at their native row positions. Duplicate
        // the first field's rows until its complementary field arrives.
        const other = scan.opposite?.pixels ?? field.pixels;
        for (let y = 0, j = 0; y < height; y++) {
            const pixels = field.weave && (y & 1) !== field.parity ? other : field.pixels;
            let i = (field.weave ? y >>> 1 : y) * field.width * 3;
            for (let x = 0; x < field.width; x++, i += 3, j += 4) {
                image.data[j] = pixels[i];
                image.data[j + 1] = pixels[i + 1];
                image.data[j + 2] = pixels[i + 2];
                image.data[j + 3] = 255;
            }
        }
        context.putImageData(image, 0, 0);
    }

    async function boot(kind: "firmware" | "disc" | "exe", source?: File | number) {
        const id = ++generation, selected = disc;
        const stale = () => id !== generation;
        const playing = continuous.checked;
        const unlocked = playing ? audio.unlock().catch(() => {}) : undefined;
        dialog.close();
        button.disabled = true;
        try {
            let machine: Machine;
            let profile: string = kind;
            if (kind === "disc") {
                if (!selected) throw new Error("Choose a disc first.");
                machine = (await discEntry(selected)).machine;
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
                machine = kind === "firmware" ? firmwareReset(bytes, selected) : directEntry(bytes, selected);
            }
            await unlocked;
            if (playing) await progress.ready;
            if (stale()) return;
            active = machine;
            audio.stop();
            report();
            const firmware = kind === "firmware";
            const label = firmware ? "BIOS reset" : "Direct entry";
            status.hidden = false;
            if (playing) {
                progress.store.attach(machine);
                showStop(true);
                const start = (game: Machine) => {
                    active = game;
                    const player = play(game, firmware ? "firmware" : "direct", input, audio, vibrate.checked, meter,
                        () => present(game), text => { status.textContent = text; }, reason => {
                            finish();
                            status.textContent = label + " · " + reason;
                        });
                    stopPlayer = player.stop;
                    present(game);
                    progress.setSession({
                        machine: game, disc, boot: profile, freeze: player.freeze, stop: stopGame,
                        restore(next) {
                            generation++;
                            player.stop();
                            game.cd.mount(undefined, game.tick);
                            input.sync(next.sio.pads, false, true);
                            start(next);
                            audio.suspend();
                        }
                    });
                };
                start(machine);
                return;
            }
            status.textContent = label + " in progress…";
            const result = await runBoot(machine, firmware ? "firmware" : "direct",
                firmware ? 33868800 : 1700000, { cancelled: stale,
                    yieldHost: () => new Promise(done => setTimeout(done, 0)) });
            if (stale()) return;
            present(machine);
            status.textContent = label + " · " + (result.reason ?? ("Check complete · PC " + result.pc +
                " · " + result.fields + " fields")) + (result.post === undefined ? "" : " · POST " + result.post);
        } catch (error) {
            if (!stale()) {
                if (active) status.textContent = "Startup stopped.";
                report(error instanceof Error ? error.message : "Could not start this program.");
            }
        } finally {
            if (!stale()) {
                if (!stopPlayer) active = undefined;
                button.disabled = false;
            }
        }
    }

    function finish() {
        if (stopPlayer) generation++;
        progress.setSession();
        stopPlayer?.();
        stopPlayer = undefined;
        showStop(false);
        if (active) active.cd.mount(undefined, active.tick);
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

    function changeDisc(image?: DiscImage) {
        const playing = !!stopPlayer;
        if (playing && active) {
            progress.changeDisc(image);
            active.cd.mount(image, active.tick);
            input.silence();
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
    changeDisc();
    return { changeDisc, get generation() { return generation; } };
}
