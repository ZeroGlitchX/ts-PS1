import { setupAudio } from "./audio.js";
import { setupBoot } from "./bootPanel.js";
import { element, load, save } from "./dom.js";
import { pollReply } from "./controller.js";
import { openFiles } from "./browserDisc.js";
import { droppedFiles } from "./discDrop.js";
import { setupInput } from "./input.js";
import standby from "../assets/standby.webp";

const consoleBody = document.querySelector<HTMLElement>(".handheld")!;
const display = document.querySelector<HTMLElement>(".screen")!;
const canvas = document.querySelector("canvas")!;
const art = new Image();
art.onload = () => { if (!element("open-screen").hidden) canvas.getContext("2d")!.drawImage(art, 0, 0); };
art.src = standby;

// Keep sampled controller bytes visible for preview diagnostics.
const input = setupInput((port, sample) => {
    consoleBody.dataset["port" + port] = Array.from(pollReply(sample),
        byte => byte.toString(16).padStart(2, "0")).join(" ").toUpperCase();
});

const theme = element("theme-toggle");
function setTheme(dark: boolean) {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.querySelector('meta[name="theme-color"]')!.setAttribute("content", dark ? "#202128" : "#e7e8eb");
    theme.setAttribute("aria-pressed", String(dark));
    theme.title = dark ? "Switch to light mode" : "Switch to dark mode";
}
setTheme(load("theme") === "dark");
theme.onclick = () => {
    setTheme(document.documentElement.dataset.theme !== "dark");
    save("theme", document.documentElement.dataset.theme!);
};

const modes = document.querySelectorAll<HTMLButtonElement>("[data-mode]");
function setMode(mode: string) {
    display.setAttribute("data-display", mode);
    for (const button of modes) button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
}
for (const button of modes) {
    const mode = button.dataset.mode!;
    if (load("display") === mode) setMode(mode);
    button.onclick = () => { setMode(mode); save("display", mode); };
}

const error = element("error");
function report(message = "") {
    error.textContent = message;
    error.hidden = !message;
}

const audio = setupAudio(report);
const picker = element<HTMLInputElement>("disc-file");
const eject = element("eject");
const title = element("info-title");
const metadata = element("metadata");
let request = 0;
const advisory = element("advisory");
const prompt = element("prompt");
const hint = element("hint");
const empty = { title: title.textContent, metadata: metadata.textContent, prompt: prompt.textContent, hint: hint.textContent };
const boot = setupBoot(canvas, art, audio, input, report);

async function preview(source: File[] | DataTransfer) {
    // A failed or superseded selection must leave the current disc alone.
    const id = ++request, generation = boot.generation;
    const stale = () => id !== request || generation !== boot.generation;
    try {
        const files = Array.isArray(source) ? source : await droppedFiles(source);
        if (stale()) return;
        const image = await openFiles(files);
        if (stale()) return;
        const playing = await boot.changeDisc(image);
        if (playing === undefined) return;
        const disc = image.info;
        title.textContent = disc.volume || disc.name;
        title.title = disc.name;
        metadata.textContent = disc.format + " · " + disc.tracks + (disc.tracks === 1 ? " track" : " tracks");
        prompt.textContent = "Disc loaded";
        hint.textContent = "Click or drop to replace";
        eject.hidden = advisory.hidden = false;
        if (!playing) advisory.textContent = "Select Boot to play or check startup.";
        report();
    } catch (cause) {
        if (!stale()) report(cause instanceof Error ? cause.message : "Could not read the disc.");
    }
}

let resume: (() => void) | undefined;
element("load-disc").onclick = element("open-screen").onclick = () => {
    resume = audio.pauseForPicker();
    picker.click();
};
picker.oncancel = () => { resume?.(); resume = undefined; };
picker.onchange = () => {
    const done = resume;
    resume = undefined;
    if (picker.files?.length) void preview([...picker.files]).finally(done);
    else done?.();
    picker.value = "";
};
eject.onclick = async () => {
    const id = ++request, generation = boot.generation;
    let playing: boolean | undefined;
    try { playing = await boot.changeDisc(); }
    catch (cause) {
        if (id === request && generation === boot.generation) {
            report(cause instanceof Error ? cause.message : "Could not eject the disc.");
        }
        return;
    }
    if (playing === undefined) return;
    title.textContent = empty.title;
    title.title = "";
    metadata.textContent = empty.metadata;
    prompt.textContent = empty.prompt;
    hint.textContent = empty.hint;
    eject.hidden = true;
    advisory.hidden = !playing;
    report();
    element("load-disc").focus();
};
window.addEventListener("dragover", e => e.preventDefault());
window.addEventListener("drop", event => {
    event.preventDefault();
    const data = event.dataTransfer;
    if (data?.types.includes("Files") && !document.querySelector("dialog[open]")) void preview(data);
});

const help = element<HTMLDialogElement>("help");
element("key-guide").append(...Array.from(document.querySelectorAll(".keyboard dl > div"), row => row.cloneNode(true)));
element("controls").onclick = () => help.showModal();
