// Keep browser File handles for worker startup. Reads stay bounded to the requested sectors.
import { openDisc, type DiscImage } from "./disc.js";

const sources = new WeakMap<DiscImage, File[]>();

export async function openFiles(files: File[]) {
    const disc = await openDisc(files.map(file => ({
        name: file.name, size: file.size,
        async read(offset, length) {
            return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
        }
    })));
    sources.set(disc, files);
    return disc;
}

export function discFiles(disc?: DiscImage) {
    if (!disc) return;
    const files = sources.get(disc);
    if (!files) throw new Error("Disc files unavailable for worker playback.");
    return files;
}
