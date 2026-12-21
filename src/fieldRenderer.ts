// Convert completed PS1 fields to the same RGBA image on either canvas.
import type { Field } from "./scanout.js";

type DisplayContext = Pick<OffscreenCanvasRenderingContext2D, "fillStyle" | "fillRect" | "createImageData" | "putImageData"> & {
    readonly canvas: { width: number; height: number };
};

export function fieldRenderer(context: DisplayContext) {
    const canvas = context.canvas;
    let image: ImageData | undefined;
    return (field?: Field, opposite?: Uint8Array) => {
        if (!field?.width || !field.height) {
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
        // Duplicate the first field's rows until its complementary field arrives.
        const other = opposite ?? field.pixels;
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
    };
}
