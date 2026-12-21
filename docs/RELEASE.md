# ts-PS1 v1.1.0

[Download ts-PS1.html](https://github.com/ZeroGlitchX/ts-PS1/releases/download/v1.1.0/ts-PS1.html) and open it in a browser. The single HTML file contains the emulator, controls, worker, artwork, font and notices. It runs offline. Supply your own BIOS and disc images. The [v1.0.0 release](https://github.com/ZeroGlitchX/ts-PS1/releases/tag/v1.0.0) remains available for studying the original single-threaded player.

## Try worker playback

1. Load your disc. For a multi-track game, select the CUE and every BIN together.
2. Open **Boot**, leave **Run continuously** on and enable **Worker playback (experimental)**. The option starts off and the browser remembers your choice.
3. Choose your BIOS and reset. Look for **Worker playback** in the status line. **Main playback (fallback)** means the page is running the game because the worker or its display was unavailable.

The worker runs the PlayStation hardware and draws to an OffscreenCanvas. The page handles controls, storage and speakers. Both paths use the same TypeScript core and software renderer. The worker can keep the controls responsive when a scene is expensive to emulate. Performance still depends on the game, device and browser.

## Sound and progress

- Both playback paths request a 44.1 kHz Web Audio context to match the PlayStation sound processor. If the browser rejects that rate, the player uses the browser default.
- Pause, save, load and disc changes wait for the current slice to finish. Pausing immediately silences queued audio and vibration.
- Version 1 save states and raw 128 KiB memory cards are compatible. Keep the same disc, BIOS and card contents for a state. Export your cards before changing browsers or file locations. Browser storage can be separate for a new file or site.

## Playback checks and limits

Neon Relay produced matching pixels, stereo samples, state and memory card data in Chrome, Firefox and Playwright WebKit on Linux. An offline WebKit worker could not read a local disc, so the player fell back to the main thread. The worker ran in all three engines in an isolated HTTPS test. A Chrome test also exchanged saves with v1.0.0 in both directions.

A player reported smoother Metal Gear Solid intro playback and responsive PlayStation controls. Heavy scenes can still miss audio deadlines. A local test of the US Disc 1 credits with SCPH-5501 recorded one scheduled gap on the worker and two on the main thread during an eight-second sample at 44.1 kHz. These are individual observations. Game compatibility remains experimental.

## Reproduce the single-file build

Use Node.js 22 and npm from the [v1.1.0 source](https://github.com/ZeroGlitchX/ts-PS1/tree/v1.1.0).

```sh
npm ci
npm run typecheck
npm run build
cmp dist/ts-PS1.html dist/app/index.html
sha256sum dist/ts-PS1.html
```

The standalone file is 336,974 bytes. Its SHA-256 is `b8c66f7def1b8deaa014670dd5d8185905156e24ad54cc51bf3a1c3a9884124f`.
