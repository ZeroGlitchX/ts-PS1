# ts-PS1 · PlayStation

**[Download ts-PS1.html](https://github.com/ZeroGlitchX/ts-PS1/releases/latest/download/ts-PS1.html)** · [v1.1.0 release](https://github.com/ZeroGlitchX/ts-PS1/releases/tag/v1.1.0)

Run original PlayStation games offline in a single HTML file. ts-PS1 emulates the North American SCPH-5501 in strict TypeScript with a software renderer, two controller ports, memory cards and save states.

Bring your own games and BIOS. Commercial compatibility is experimental. See [tested scenes and performance](docs/RELEASE.md) and the [hardware guide](docs/TECHNICAL.md).

![Gray ts-PS1 console showing a sunset drive into the city, with twin sticks, four shoulder buttons and a red analog indicator](docs/console.jpg)

## Start a game

**Drop one extracted disc folder anywhere on the page.** Keep the `.cue` and all its `.bin` tracks directly inside that folder. For multi-disc games, drop the individual disc folder. A folder with one ISO or one single-track raw BIN also works. The loader ignores cover art, notes and subfolders.

Check the track count before booting. Loading just the first BIN of a multi-track game can start the game without its music. If your browser cannot read dropped folders, choose **Load disc** and select the CUE and every BIN it references together.

Keep raw images for preservation. A conventional 2,048-byte ISO can hold the filesystem but drops separate audio tracks and cannot represent complete [Mode 2 Form 2 sectors](https://psx-spx.consoledev.net/cdromformat/) used for XA audio. With a US disc, open **Boot** and choose your local `scph5501.bin` separately. Leave **Run continuously** on for gameplay.

**Run continuously** is on by default for all three boot options. The screen can go black during startup and scene changes. The disc prompt returns when you stop. In Hot Shots Golf (USA), press **Start** at the title, then use **Cross** to confirm menu choices.

| Boot option | What it runs |
| --- | --- |
| **Choose BIOS and reset** or **Reset with BIOS** | A 512 KiB raw firmware dump from the CPU reset vector, with or without a disc. Uses the selected default if available. |
| **Start disc directly** | The executable named by `SYSTEM.CNF` on the loaded disc. If that file is absent, the loader looks for `PSX.EXE`. |
| **Choose PS-X EXE** | A local PlayStation executable with an optional disc already loaded. |

The last two options skip firmware initialization. A program that needs the BIOS kernel can stop at its first system call. Turn off **Run continuously** for a short startup check. The browser allows 1,700,000 clocks for direct entry and 33,868,800 for reset. A completed check only means the CPU reached the clock limit.

**Pause** releases the speakers and motors. **Resume** continues play. Opening a settings dialog or leaving the page pauses the game. **Stop** returns to standby with the disc still mounted. **Eject** opens the lid and keeps the console running.

### Try worker playback

Open **Boot**, leave **Run continuously** on and check **Worker playback (experimental)**. It starts off by default. The browser remembers your choice. Start the game and look for **Worker playback** in the status line.

The [worker](docs/TECHNICAL.md#worker-playback) runs the PlayStation and draws the picture while the page handles controls, storage and speakers. If worker startup fails, the page starts the game and shows **Main playback (fallback)**. A stopped worker cannot return unsaved progress. Keep a recent save in demanding games.

Both paths request 44.1 kHz audio. The browser default is used if the requested rate is unavailable. The [original single-threaded release](https://github.com/ZeroGlitchX/ts-PS1/releases/tag/v1.0.0) remains available for study.

### Remember a BIOS

In **Boot**, choose **Import BIOS** to store one or more dumps in this browser. The first import sets a default. Choose another file in **Default BIOS** to remember that choice, then click **Reset with BIOS**. The eight digits beside each name are its CRC32 checksum. **Replace** updates the selected entry. **Remove** asks for confirmation and leaves cards and states alone. To load a state later you still need its original firmware.

**Choose BIOS and reset** opens a file for one boot. With a default saved, **Use once…** does the same without changing the library. BIOS imports stay in IndexedDB for the current browser profile and origin. Clearing site data can erase BIOS files, cards and states. Keep the originals and export your cards. One-time boot works even if storage is blocked.

### Change discs during play

When the game asks for the next disc, drop its folder onto the page or click **Change disc** and select its files together. The emulator checks the replacement before opening the lid. Cancelling or selecting an invalid image leaves the current disc in place.

To leave the drive open, choose **Eject** and later **Insert disc**. The running game keeps its RAM, firmware, controllers and memory cards. A paused game stays paused. Save slots follow the disc currently in the drive. To return to a slot on another disc, mount that disc first. **Stop** ends the session.

## Preserving progress

**Memory cards** hold in-game saves across titles. Both ports start with formatted 128 KiB cards. Choose a port and **Export** to download its complete 131,072-byte `.mcr` image. Use **Import** to move a raw card to another browser. Check the port and choose **Back up current** before confirming. Replacement stops active play and affects **every game on that card**. The import dialog also offers the previous backup after a successful replacement.

**Save states** capture a moment in play. Choose **Quick** for one temporary state that lasts until reload, or **Slot 1** through **Slot 9** for persistent states. Save replaces the selected slot. To load after a restart, start the same disc or program with the same boot method and firmware, then choose the slot and **Load**. The first state operation reads the full disc in small chunks to identify it. Press **Resume** to continue.

Both cards must still match the state. If an in-game save has changed either card, the emulator refuses to rewind it. Use the game's own load command or a newer state. Keep exported cards as backups. IndexedDB storage depends on browser, profile and origin. If storage is blocked, the page offers temporary cards, import, export and Quick. Export before closing or reloading. Short startup checks only use temporary cards.

## Controls and display

- [Drop a disc folder](src/discDrop.ts) or use **Load disc** to select the extracted files together. The [inspector](src/disc.ts) reads the primary volume descriptor. A successful read identifies a volume, without certifying bootability or disc integrity.
- Volume and mute control speaker output. Starting the sound check unmutes it. Pixel, Smooth and CRT alter the preview only. Switch the page theme independently.
- Toggle **FPS** under **Display** to see screen updates per second and emulation speed during play. The setting starts off and is remembered in this browser. At **100%**, one PlayStation second takes one real second. A game drawing 30 new pictures a second can still show 60 updates.
- Press several buttons together or drag on the D-pad for diagonals. Keyboard and touch operate port 1. Select **Set up** to assign either of two gamepads, inspect raw buttons and axes, remap individual inputs or run the guided test. **Use mapping** updates the draft. **Apply** saves it. **Cancel** discards it. If the browser hides the pad, press a button while the page has focus and use HTTPS or localhost for network testing.
- You can [save progress](#preserving-progress) during continuous play. Game Start and player Pause are separate.

### Try the DualShock

Both ports start with a DualShock in digital mode. Press **Analog** between the sticks or **M** to toggle Player 1. The red light indicates analog mode. Move both sticks together or drag the on-screen caps. Tap a cap for L3 or R3. Keyboard movement uses full travel.

1. Under **Gamepad → Set up**, choose a port and its PS1 controller. **Original digital pad** disables the mode switch. Select **DualShock · Analog** to enable both sticks on either port. Assign your physical gamepad separately.
2. Open **Sticks** with the pad connected. Move each stick and check the crosshairs. Change the axis selectors or invert individual directions if needed. Assigning an axis already in use swaps the two assignments.
3. Let go of both sticks and press **Center sticks**. Each coordinate should read 128 at rest. Tune the two dead zones independently. **Test vibration** sends one short pulse when supported. Enable guest vibration in **Boot** for devices whose browser exposes both motors.
4. Choose **Apply** to keep both ports' settings. Controller type persists per port and calibration follows the physical gamepad profile. DualShock returns to digital mode at power-up. **Cancel** discards the draft.

| Control | Keyboard | Standard gamepad |
| --- | --- | --- |
| D-pad | Arrow keys | D-pad or left stick in digital mode |
| Cross / Circle | Z / X | South / East |
| Square / Triangle | A / S | West / North |
| L1 / R1 | Q / W | Bumpers |
| L2 / R2 | 1 / 2 | Triggers |
| Select / Start | Shift / Enter | View / Menu |
| Toggle Player 1 analog mode | M | On-screen Analog button |
| Left stick, up / left / down / right | T / F / G / H | Left stick |
| Right stick, up / left / down / right | I / J / K / L | Right stick |
| L3 / R3 | C / V | Press left / right stick |

## Inside ts-PS1

![Console architecture. The CPU controls DMA between RAM, disc, GPU, audio and video decode. Controller and card traffic share a serial port. The browser presents frames and audio and stores progress.](assets/ps1-architecture.svg)

The preview and [emulated pads](src/pad.ts) share the [five-byte digital and nine-byte analog encoder](src/controller.ts). In the headless machine, [SIO0](src/sio.ts) clocks the bytes and raises interrupts. The [geometry engine](src/gte.ts) handles fixed-point transforms, projection and lighting. Software chooses the polygon order in RAM before DMA sends the commands to the GPU.

## Build and open

Use Node.js 22 and npm. The preview runs offline without a game or BIOS.

```sh
npm ci
npm run typecheck
npm run build
```

Open `dist/ts-PS1.html` directly. The same standalone file is at `dist/app/index.html`. For development, run `npm run build:preview` and open [index.html](index.html). The build includes the runtime artwork, CSS, scripts, [font and license](assets/press-start-2p-LICENSE.txt). No WebAssembly is used.

## Standby artwork

[standby.png](assets/standby.png) is the editable 320 × 240 master. To change the image, export your version as [standby.webp](assets/standby.webp) and rebuild. The builder embeds that file as supplied. The case, prompts and filters are separate.

The case, panel and input setup adapt [ts-SNES](assets/snes-ui-LICENSE.txt). The standalone file includes its MIT notice and the font license.
