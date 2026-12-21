import { createHash } from "node:crypto";
import { copyFile, link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { build, transform } from "esbuild";

// Bundle the worker separately, then embed its source so file:// needs no fetch.
const bundle = { bundle: true, format: "iife", target: "es2022" };
const worker = await build({ ...bundle, entryPoints: ["dist/displayWorker.js"], minify: true, write: false });
await build({
    ...bundle, entryPoints: ["dist/main.js"], loader: { ".webp": "dataurl" }, outfile: "dist/app.js",
    define: { DISPLAY_WORKER_SOURCE: JSON.stringify(worker.outputFiles[0].text) }
});
if (process.argv.includes("--preview")) process.exit(0);

const [template, manifest, license, uiLicense, script, css] = await Promise.all([
    readFile("index.html", "utf8"),
    readFile("package.json", "utf8"),
    readFile("assets/press-start-2p-LICENSE.txt", "utf8"),
    readFile("assets/snes-ui-LICENSE.txt", "utf8"),
    readFile("dist/app.js", "utf8"),
    build({ entryPoints: ["styles.css"], bundle: true, minify: true, write: false,
        target: "es2022", loader: { ".woff2": "dataurl" } })
]);
const js = await transform(script, { minify: true, target: "es2022" });
const { version } = JSON.parse(manifest);
const page = template
    .replace("<head>", `<head>\n    <meta name="generator" content="ts-PS1 ${version}">`)
    .replace('<link rel="stylesheet" href="styles.css">', () =>
        `<style>/*\n${uiLicense.trim()}\n\n${license.trim()}\n*/\n${css.outputFiles[0].text}</style>`)
    .replace('<script defer src="dist/app.js"></script>', () => `<script type="module">${js.code}</script>`);

if (/<(?:script|link|img)\b[^>]*\b(?:src|href)="(?!data:)/i.test(page)
    || /(?:^|[:\s,])url\((?!["']?data:)/i.test(css.outputFiles[0].text)) {
    throw new Error("Standalone page still references an external file");
}
await mkdir("dist/app", { recursive: true });
// Keep both documented entry points usable as ordinary, portable files.
const standalone = "dist/ts-PS1.html";
const index = "dist/app/index.html";
await writeFile(standalone, page);
await rm(index, { force: true });
try {
    await link(standalone, index);
} catch (error) {
    // Filesystems such as FAT and mounts spanning devices may lack hard links.
    if (!["EXDEV", "EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error.code)) throw error;
    await copyFile(standalone, index);
}
console.log(`Built ${standalone} (${Buffer.byteLength(page)} bytes)`);
console.log("SHA-256", createHash("sha256").update(page).digest("hex"));
