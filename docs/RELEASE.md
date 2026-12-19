# ts-PS1 v1.0.0

Open `ts-PS1.html` in a browser. The 233,218-byte file includes the emulator, controls, artwork, font and notices. It runs offline. Supply your own disc images and BIOS. See the [user guide](../README.md) for controls and save management.

For a multi-track game, drop a folder containing one CUE and all its BIN tracks. Check the track count before starting. For US games, open **Boot** and load your SCPH-5501 dump. Direct entry skips the BIOS kernel, which many games need. Use **Change disc** when a running game requests another disc.

Export your memory cards before clearing browser data, changing browsers or moving the HTML file. A save state requires matching media, boot settings and card contents.

## Compatibility

These observations cover individual scenes on US discs with SCPH-5501. Longer sessions, other releases and other firmware may behave differently.

| Game | Observed in play |
| --- | --- |
| Metal Gear Solid, Disc 1, Rev 1 | Reached the underwater opening credits on Normal. Heavy scenes can still stutter. |
| Ridge Racer | Reached the race with the CUE/BIN image. The complete disc has 14 tracks. Loading only the first BIN omits the audio tracks. |
| Castlevania | The sampled prologue ran at 59.75 display updates per second in a single spot check. |
| Hot Shots Golf | Reached the first tee at Green Country Club in Stroke Mode and played a shot. |
| Parasite Eve, Disc 1 | New Game completed the opening movie and reached name entry and dialogue. The in-game Disc 2 prompt remains unverified. |

### Playback measurements

The final renderer comparison used Chrome 159.0.8154.58 on a Ryzen 7 260 with Radeon 780M and Web Audio enabled. Values below are medians from five runs per scene after 120 warm-up slices. FPS counts presentations, including repeated buffers. The p95 column shows the 95th percentile of work per slice. Gaps count discontinuities in scheduled audio. The close-up is part of the longer credits sample.

| Scene, emulated seconds | Speed | FPS | p95 work | Audio gaps |
| --- | ---: | ---: | ---: | ---: |
| Metal Gear Solid credits, 52–70 | 99.9% | 59.7 | 21.5 ms | 1 |
| Metal Gear Solid close-up, 59–60 | 98.8% | 59.3 | 19.8 ms | 0 |
| Ridge Racer, 52–60 | 99.6% | 59.6 | 22.0 ms | 1 |

The [software renderer](../src/rasterizer.ts) specializes common four-bit textures while retaining per-pixel VRAM and palette reads. The close-up improved from 49.3 to 59.3 FPS on the same host. Some slices still exceed the 16.67 ms budget. Timing has yet to be compared directly with a physical PU-18 board.

## Build verification

The local release suite passed 190 tests, eight hardware probes and offline Chrome checks. The checks covered disc changes, BIOS storage, card import and export, state restoration and storage failures. The public source includes the standalone builder. Reproduce the release from the `v1.0.0` tag with Node.js 22 and npm.

```sh
npm ci
npm run typecheck
npm run build
cmp dist/ts-PS1.html dist/app/index.html
sha256sum dist/ts-PS1.html
```

Expected SHA-256 is `f918bffaf50e825f28184b6fdbb97ceeaa739efbb847013730082eb9a93f2219`.
