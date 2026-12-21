import { blankCard, checkCard } from "./card.js";
import type { Machine } from "./machine.js";
import { crc32, type Snapshot } from "./state.js";

const storeName = "progress";
interface RecordImage { revision: number; image: Uint8Array; crc: number }
export interface BiosIndex {
    revision: number;
    entries: { id: number; name: string }[];
    selected?: number;
}

function open() {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("ts-ps1", 1);
        request.onupgradeneeded = () => request.result.createObjectStore(storeName);
        request.onerror = request.onblocked = () => reject(new Error("Storage unavailable."));
        request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => db.close();
            resolve(db);
        };
    });
}

// Resolve writes only after commit. A stale tab cannot silently replace a
// newer card. Revision comparison and replacement share one transaction.
function transact<T>(db: IDBDatabase, key: string, write?: (store: IDBObjectStore, old?: T) => void) {
    return new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(storeName, write ? "readwrite" : "readonly");
        const store = tx.objectStore(storeName);
        const request = store.get(key);
        let failure: unknown;
        request.onsuccess = () => {
            try { write?.(store, request.result); }
            catch (error) { failure = error; tx.abort(); }
        };
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(failure ?? new Error("Storage transaction failed. Check free space."));
    });
}

function verified(record: RecordImage) {
    checkCard(record.image);
    if (record.crc !== crc32(record.image)) throw new Error("Stored card checksum failed.");
    return record.image;
}

export class ProgressStore {
    private db?: IDBDatabase;
    private readonly images: Uint8Array[] = [blankCard(), blankCard()];
    private readonly revisions = [0, 0];
    private readonly pending = [Promise.resolve(), Promise.resolve()];
    private readonly backups: (Uint8Array | undefined)[] = [];
    private readonly blocked = [false, false];

    constructor(private readonly warn: (message: string) => void) {}

    async init() {
        try {
            const db = await open();
            const records = await Promise.all([0, 1].map(i => transact<RecordImage>(db, "card" + i)));
            this.db = db;
            records.forEach((record, i) => {
                if (!record) return;
                try {
                    this.images[i] = verified(record);
                    this.revisions[i] = record.revision;
                } catch {
                    this.blocked[i] = true;
                    this.warn(`Port ${i + 1} has a damaged stored card. Using a temporary card. Export before leaving.`);
                }
            });
        } catch {
            this.warn("Session only. Export cards before leaving. Quick saves end when you reload.");
        }
    }

    get persistent() { return !!this.db; }

    async biosIndex(): Promise<BiosIndex> {
        if (!this.db) throw new Error("Storage unavailable. Choose a BIOS for one boot.");
        const saved = await transact<BiosIndex>(this.db, "bios");
        if (!saved) return { revision: 0, entries: [] };
        if (!Number.isSafeInteger(saved.revision) || !Array.isArray(saved.entries) ||
            !saved.entries.every(entry => entry && typeof entry.name === "string" && entry.id === (entry.id >>> 0)) ||
            (saved.entries.length ? !saved.entries.some(entry => entry.id === saved.selected) : saved.selected !== undefined)) {
            throw new Error("Damaged BIOS list. Choose a BIOS for one boot.");
        }
        return saved;
    }

    async bios(id: number) {
        const image = this.db && await transact<Uint8Array>(this.db, "bios/" + id);
        if (!(image instanceof Uint8Array) || crc32(image) !== id) {
            throw new Error("Stored BIOS missing or damaged. Replace it in Boot.");
        }
        return image;
    }

    // Commit the selection and its ROMs together. Changing the default
    // touches only the index, so other images stay outside the page heap.
    async updateBios(next: BiosIndex, imports = new Map<number, Uint8Array>()) {
        if (!this.db) throw new Error("Storage unavailable.");
        const index = { ...next, revision: next.revision + 1 };
        await transact<BiosIndex>(this.db, "bios", (store, old) => {
            if ((old?.revision ?? 0) !== next.revision) throw new Error("BIOS list changed in another tab. Reopen Boot.");
            for (const { id } of old?.entries ?? []) {
                if (!index.entries.some(entry => entry.id === id)) store.delete("bios/" + id);
            }
            for (const [id, image] of imports) store.put(image, "bios/" + id);
            store.put(index, "bios");
        });
        return index;
    }

    attach(machine: Machine) {
        machine.sio.cards.forEach((card, i) => card.mount(this.images[i], () => this.changed(i)));
    }

    // Mirror only the frame committed by the worker. Both playback paths
    // share the same directory checks and durable revision transaction.
    writeFrame(i: number, offset: number, bytes: Uint8Array) {
        this.images[i].set(bytes, offset);
        this.changed(i);
    }

    private changed(i: number) {
        // Keep the last consistent directory until all its links agree.
        try { checkCard(this.images[i]); }
        catch { return; }
        const copy = this.images[i].slice();
        this.pending[i] = this.pending[i].then(() => this.commit(i, copy, false)).catch(error => {
            this.warn(`Port ${i + 1} could not save. ${error.message} Export before leaving.`);
        });
    }

    private async commit(i: number, image: Uint8Array, replace: boolean) {
        if (!this.db || this.blocked[i]) return;
        const key = "card" + i, revision = this.revisions[i];
        const record = { revision: revision + 1, image, crc: crc32(image) };
        await transact<RecordImage>(this.db, key, (store, old) => {
            if ((old?.revision ?? 0) !== revision) throw new Error("Card changed in another tab. Reload first.");
            if (replace) {
                const previous = this.images[i];
                store.put(old ?? { image: previous, revision, crc: crc32(previous) }, "backup" + i);
            }
            store.put(record, key);
        });
        this.revisions[i]++;
    }

    export(i: number) { return this.images[i].slice(); }

    async replace(i: number, candidate: Uint8Array) {
        const image = candidate.slice();
        checkCard(image);
        await this.pending[i];
        await this.commit(i, image, true);
        this.backups[i] = this.images[i];
        this.images[i] = image;
    }

    async backup(i: number) {
        if (this.backups[i]) return this.backups[i];
        const record = this.db && await transact<RecordImage>(this.db, "backup" + i);
        return record && verified(record);
    }

    async slot(profile: string, slot: number, data?: Snapshot) {
        if (!this.db || !Number.isInteger(slot) || slot < 1 || slot > 9) throw new Error("State slot unavailable.");
        const key = `state/${slot}/${profile}`;
        return transact<Snapshot>(this.db, key, data && (store => { store.put(data, key); }));
    }
}
