import { cardSize, checkCard } from "./card.js";
import type { DiscImage } from "./disc.js";
import { element } from "./dom.js";
import { discIdentity, type Snapshot } from "./state.js";
import { ProgressStore } from "./storage.js";

interface Session {
    disc?: DiscImage;
    boot: string;
    freeze(autoResume: boolean): Promise<() => void>;
    mount(disc?: DiscImage): void | Promise<void>;
    save(profile: string): Promise<Snapshot>;
    restore(profile: string, data: Snapshot): Promise<void>;
    stop(): void;
}

function download(image: Uint8Array, port: number, suffix = "") {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([image.slice()], { type: "application/octet-stream" }));
    link.download = `ts-PS1-port-${port + 1}${suffix}.mcr`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

export function setupProgress() {
    const button = (id: string) => element<HTMLButtonElement>(id);
    const port = element<HTMLSelectElement>("card-slot"), slot = element<HTMLSelectElement>("save-slot");
    const picker = element<HTMLInputElement>("card-file");
    const dialog = element<HTMLDialogElement>("card-dialog");
    const note = element("progress-note"), warning = element("progress-warning");
    const save = button("save-state"), load = button("load-state");
    const importer = button("import-card"), exporter = button("export-card");
    const previous = button("previous-card");
    const store = new ProgressStore(message => {
        warning.textContent = message;
        warning.hidden = false;
    });
    const discs = new WeakMap<DiscImage, string>();
    let active: Session | undefined, quick: Snapshot | undefined;
    let busy = false, available = false;
    function report(message = "") {
        note.hidden = !message;
        note.textContent = message;
    }
    function update() {
        port.disabled = importer.disabled = exporter.disabled = busy || !available;
        save.disabled = load.disabled = slot.disabled = busy || !active;
        button("load-disc").disabled = button("eject").disabled = busy && !!active;
    }
    const ready = store.init().then(() => {
        if (store.persistent) {
            for (let i = 1; i <= 9; i++) slot.add(new Option("Slot " + i));
            slot.selectedIndex = 1;
        }
        available = true;
        update();
    });
    function setSession(session?: Session) {
        active = session;
        report();
        update();
    }
    // Hold one pause across the whole operation, including IndexedDB and
    // disc identification. Stop still works and invalidates this session.
    async function exclusive(action: () => Promise<void>, autoResume = false) {
        if (busy) throw new Error("Wait for the current disc or save operation to finish.");
        const session = active;
        busy = true;
        report();
        update();
        let release: (() => void) | undefined;
        try {
            if (session) release = await session.freeze(autoResume);
            if (session === active) await action();
        } finally {
            busy = false;
            update();
            release?.();
        }
    }
    async function changeDisc(disc?: DiscImage) {
        const session = active;
        if (!session) return;
        await exclusive(async () => {
            await session.mount(disc);
            // A rejected mount leaves the previous slot identity intact.
            if (session === active) setSession({ ...session, disc });
        }, true);
    }
    async function work(action: () => Promise<void>) {
        const session = active;
        try { await exclusive(action); }
        catch (e) {
            if (active === session) report(e instanceof Error ? e.message : "Could not update progress.");
        }
    }

    exporter.onclick = () => download(store.export(port.selectedIndex), port.selectedIndex);
    importer.onclick = () => picker.click();
    picker.onchange = () => {
        const file = picker.files?.[0], i = port.selectedIndex;
        picker.value = "";
        if (!file) return;
        void work(async () => {
            const session = active;
            if (file.size !== cardSize) throw new Error("Choose a raw 131,072-byte .mcr card.");
            const data = new Uint8Array(await file.arrayBuffer());
            const used = checkCard(data);
            const backup = await store.backup(i);
            if (session !== active) return;
            button("backup-card").onclick = () => download(store.export(i), i, "-backup");
            previous.hidden = !backup;
            previous.onclick = () => { if (backup) download(backup, i, "-previous"); };
            element("card-title").textContent = `Replace Port ${i + 1}?`;
            element("card-details").textContent = `${file.name} uses ${used} of 15 blocks.` +
                (session ? " Confirming will stop the current game." : "");
            dialog.returnValue = "";
            await new Promise<void>(done => {
                dialog.onclose = () => done();
                dialog.showModal();
            });
            if (dialog.returnValue !== "replace" || session !== active) return;
            await store.replace(i, data);
            if (active === session) session?.stop();
            report(`Port ${i + 1} imported · ${15 - used} free blocks`);
        });
    };

    async function state(write: boolean) {
        const session = active, n = slot.selectedIndex;
        if (!session) return;
        const { boot, disc } = session;
        if (disc && !discs.has(disc)) {
            report("Checking disc for save slots…");
            discs.set(disc, await discIdentity(disc, () => active !== session));
        }
        if (active !== session) return;
        const profile = boot + "/" + (disc ? discs.get(disc) : "empty");
        const label = n ? "Slot " + n : "Quick";
        if (write) {
            const data = await session.save(profile);
            if (active !== session) return;
            if (n) await store.slot(profile, n, data);
            else quick = data;
            if (active !== session) return;
            report(label + " saved.");
        } else {
            const data = n ? await store.slot(profile, n) : quick;
            if (active !== session) return;
            if (!data) throw new Error(label + " is empty.");
            await session.restore(profile, data);
            if (active !== session) return;
            report(label + " loaded.");
        }
    }
    save.onclick = () => void work(() => state(true));
    load.onclick = () => void work(() => state(false));
    return { ready, store, setSession, changeDisc };
}
