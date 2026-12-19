import { checkFirmware } from "./boot.js";
import { romSize } from "./bus.js";
import { element } from "./dom.js";
import { crc32 } from "./state.js";
import type { BiosIndex, ProgressStore } from "./storage.js";

export function setupBios(store: ProgressStore, ready: Promise<void>, boot: (source: File | number) => void) {
    const button = (id: string) => element<HTMLButtonElement>(id);
    const reset = button("boot-bios"), once = button("bios-once");
    const add = button("bios-import"), replace = button("bios-replace"), remove = button("bios-remove");
    const list = element<HTMLSelectElement>("bios-list"), note = element("bios-note");
    const file = element<HTMLInputElement>("bios-file"), picker = element<HTMLInputElement>("bios-files");
    const actions = element("bios-actions"), confirm = element("bios-confirm");
    let index: BiosIndex = { revision: 0, entries: [] };
    let busy = false, available = false;

    function render() {
        const saved = index.selected !== undefined;
        list.replaceChildren(...index.entries.map(({ name, id }) =>
            new Option(name + " · " + id.toString(16).padStart(8, "0"), String(id))));
        list.value = String(index.selected);
        list.hidden = actions.hidden = !saved;
        confirm.hidden = true;
        list.disabled = reset.disabled = replace.disabled = remove.disabled = once.disabled = busy;
        add.disabled = busy || !available;
        reset.textContent = saved ? "Reset with BIOS" : "Choose BIOS and reset";
    }

    async function work(action: () => Promise<string>) {
        if (busy) return;
        busy = true;
        render();
        note.textContent = "";
        try { note.textContent = await action(); }
        catch (error) { note.textContent = error instanceof Error ? error.message : "Could not update the BIOS list."; }
        finally { busy = false; render(); }
    }

    function refresh() {
        void work(async () => {
            await ready;
            available = false;
            index = { revision: 0, entries: [] };
            index = await store.biosIndex();
            available = true;
            return index.entries.length ? "Selection saved in this browser." :
                "Import 512 KiB files to keep them in this browser.";
        });
    }

    reset.onclick = () => index.selected === undefined ? file.click() : boot(index.selected);
    once.onclick = () => file.click();
    file.onchange = () => {
        const source = file.files?.[0];
        file.value = "";
        if (source) boot(source);
    };

    add.onclick = () => { picker.multiple = true; picker.click(); };
    replace.onclick = () => { picker.multiple = false; picker.click(); };
    picker.onchange = () => {
        const files = Array.from(picker.files ?? []);
        const replacing = !picker.multiple;
        picker.value = "";
        if (!files.length) return;
        void work(async () => {
            const entries = [...index.entries], images = new Map<number, Uint8Array>();
            const target = replacing ? list.selectedIndex : -1;
            for (const source of files) {
                if (source.size !== romSize) throw new Error("Choose a 512 KiB raw PlayStation BIOS dump.");
                const image = new Uint8Array(await source.arrayBuffer());
                checkFirmware(image);
                const id = crc32(image);
                if (entries.some((entry, i) => entry.id === id && i !== target)) {
                    if (replacing) throw new Error("That BIOS is already in the list.");
                    continue;
                }
                const entry = { id, name: source.name };
                if (target < 0) entries.push(entry);
                else entries[target] = entry;
                images.set(id, image);
            }
            if (!images.size) return "Already imported. The list is unchanged.";
            const selected = replacing ? entries[target].id : index.selected ?? entries[0].id;
            index = await store.updateBios({ ...index, entries, selected }, images);
            return replacing ? "Default BIOS replaced." : "Saved in this browser. Select a BIOS to make it the default.";
        });
    };

    list.onchange = () => {
        const selected = Number(list.value);
        void work(async () => {
            index = await store.updateBios({ ...index, selected });
            return "Default BIOS saved.";
        });
    };
    remove.onclick = () => {
        actions.hidden = list.disabled = true;
        add.disabled = reset.disabled = true;
        confirm.hidden = false;
        note.textContent = "Remove the selected BIOS from this browser?";
        button("bios-keep").focus();
    };
    button("bios-keep").onclick = () => {
        render();
        note.textContent = "";
        remove.focus();
    };
    button("bios-delete").onclick = () => void work(async () => {
        const entries = index.entries.filter(entry => entry.id !== index.selected);
        index = await store.updateBios({ ...index, entries, selected: entries[0]?.id });
        return "BIOS removed. Memory cards and save states are unchanged.";
    });
    return { refresh };
}
