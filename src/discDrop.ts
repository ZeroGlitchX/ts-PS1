type DropItem = DataTransferItem & {
    getAsFileSystemHandle?(): Promise<FileSystemDirectoryHandle | FileSystemFileHandle | null>;
};

type Folder = FileSystemDirectoryHandle | FileSystemDirectoryEntry;
const discFile = /^(?!\.).+\.(cue|bin|iso)$/i;

// Inspect just this folder. Child folders may contain other discs or saves.
async function folderFiles(folder: Folder) {
    const files: Array<() => Promise<File>> = [];
    let cues = 0, isos = 0;
    function add(name: string, open: () => Promise<File>) {
        if (!discFile.test(name)) return;
        if (/\.cue$/i.test(name)) cues++;
        if (/\.iso$/i.test(name)) isos++;
        files.push(open);
        if (cues + isos > 1 || files.length > 100 || (isos && files.length > 1)) {
            throw new Error("Drop a folder containing just one disc, or select its files together.");
        }
    }

    if ("kind" in folder) {
        for await (const entry of folder.values()) {
            if (entry.kind === "file") add(entry.name, () => (entry as FileSystemFileHandle).getFile());
        }
    } else {
        const reader = folder.createReader();
        // A directory can arrive in several batches. Only an empty batch ends the list.
        for (;;) {
            const batch = await new Promise<FileSystemEntry[]>((done, fail) => reader.readEntries(done, fail));
            if (!batch.length) break;
            for (const entry of batch) {
                if (entry.isFile) add(entry.name, () => new Promise<File>((done, fail) =>
                    (entry as FileSystemFileEntry).file(done, fail)));
            }
        }
    }
    if (!files.length) throw new Error("Drop the folder that directly contains the extracted CUE, BIN or ISO files.");
    if (!cues && files.length > 1) throw new Error("Multiple BIN files need their CUE sheet in the same folder.");
    return Promise.all(files.map(open => open()));
}

export async function droppedFiles(data: DataTransfer): Promise<File[]> {
    // Capture all drop-only data before yielding. Keep ordinary file drops intact.
    const files = [...data.files];
    const items = [...data.items].filter(item => item.kind === "file") as DropItem[];
    const entries = items.map(item => item.webkitGetAsEntry?.());
    if (entries.every(entry => entry?.isFile)) return files;
    const handles = await Promise.all(items.map(item => item.getAsFileSystemHandle?.().catch(() => null)));
    const folder = handles.find(handle => handle?.kind === "directory") ??
        entries.find((entry): entry is FileSystemDirectoryEntry => !!entry?.isDirectory);
    if (!folder) return files;
    if (items.length !== 1) throw new Error("Drop one disc folder at a time.");
    try {
        return await folderFiles(folder);
    } catch (error) {
        if (error instanceof DOMException) throw new Error("Could not read the folder. Use Load disc to select its files together.");
        throw error;
    }
}
