# ts-PS1 hardware notebook

[User guide](../README.md) · [Compatibility](RELEASE.md) · [System overview](../assets/ps1-architecture.svg)

## Evidence and first board

The first target is the original North American SCPH-5501 (PU-18 family, NTSC), original digital or SCPH-1200 DualShock controllers and 128 KiB memory cards. The headless core runs generated MIPS programs with a geometry coprocessor, GPU, SPU, two controller ports and a shared CPU and DMA bus. The browser supports startup checks and continuous play. No physical console capture has been made.

### Manufacturer and standards references

1. Sony Computer Entertainment, [PlayStation Hardware, August 1998](https://psx.arthus.net/sdk/Psy-Q/DOCS/Devrefs/Hardware.pdf), archived developer reference. Chapter 1 describes the system. [Chapter 2, table 2-1](https://psx.arthus.net/sdk/Psy-Q/DOCS/Devrefs/Hardware.pdf#page=17) specifies the customized R3000A-based CPU, little-endian bus, system clock and caches. Chapter 3 covers the GTE and GPU frame buffer. [Chapter 4, table 4-1](https://psx.arthus.net/sdk/Psy-Q/DOCS/Devrefs/Hardware.pdf#page=36) covers voices and sample frequency. Use this as a functional baseline. Its SDK view leaves many register edges unspecified.
2. Sony, [SCPH-5500/5501/5502/5503 service manual](https://delta-island.com/downloads/sony-ps1/service-manual/playstation-ps1-service-manual-SCPH-5500_5501_5502_5503.pdf), archived scan. Use the model table and section 3, PU-18 board layouts and schematics, when checking oscillator and chip variants. Do not transfer a later PS one timing measurement to this board without checking it.
3. IDT, [R30xx Family Software Reference Manual, revision 1.0](https://cgi.cse.unsw.edu.au/~cs3231/doc/R3000.pdf), chapter 2 on instruction scheduling and delay slots. Apply the integer pipeline model only where the Sony implementation agrees. COP2 is the GTE. Use the console's address translation and exception behavior.
4. Ecma International, [ECMA-119, second edition, December 1987](https://ecma-international.org/wp-content/uploads/ECMA-119_2nd_edition_december_1987.pdf), sections 8.4.1–8.4.9 and 8.4.18. The primary descriptor identifies a volume. A volume label alone cannot identify a game's executable or revision.

## Bus map

The [bus](../src/bus.ts) maps main RAM, the scratchpad and a read-only copy of the supplied or generated boot ROM. A single 2 MiB RAM array backs the first 8 MiB of physical addresses. The low 512 MiB of KUSEG, KSEG0 and KSEG1 share the physical map. User mode cannot access the kernel segments. The scratchpad accepts data through KUSEG and KSEG0 only. The model enables it from the start.

The [machine](../src/machine.ts) connects the interrupt controller, DMA, timers, GPU, MDEC, SPU, SIO0 and CD-ROM controller. The bus also exposes cache control at virtual address `FFFE0130`. Accesses to missing devices and writes to ROM stop execution with `CpuStop`. It reports the CPU step, PC, access address and opcode when available, leaving the instruction ready to retry. A guest address or bus exception updates COP0 and vectors to a handler. `cpu.fault` records the exception for that step. An optional `bus.trace` callback receives successful transfers with the address, width, value and byte mask.

The [memory map](https://psx-spx.consoledev.net/memorymap/) and [I/O tables](https://psx-spx.consoledev.net/iomap/) fill in addresses omitted by the developer manual. Values below are physical except for the reset PC. Decode segment, cacheability, width and device before reading an array.

| Address or owner | Resource | First check |
| --- | --- | --- |
| `00000000–001FFFFF` | 2 MiB main RAM | Cached and uncached aliases, then mirrors and write visibility |
| `1F800000–1F8003FF` | 1 KiB scratchpad | Last word and invalid uncached alias |
| `1F801040–1F80104F` | SIO0 controller and card port | Select, bytes, ACK, receive IRQ and deselect |
| `1F801070 / 1074` | Interrupt status / mask | Pending while masked, then acknowledge |
| `1F801080–1F8010FF` | Seven DMA channels and controls | Ordering table, linked list termination and IRQ |
| `1F801100–1F80112F` | Three timers | Target versus overflow, blanking and gate sources |
| `1F801800–1F801803` | Indexed CD-ROM interface | Parameter, response and sector FIFO ordering |
| `1F801810 / 1814` | GPU data / control and status | Readback after an odd pixel count |
| `1F801820 / 1824` | Motion decoder | Command length and DMA handshake |
| `1F801C00–1F801E7F` | SPU | Voice start, address units and transfer IRQ |
| `1FC00000–1FC7FFFF` | 512 KiB boot ROM | First uncached instruction at `BFC00000` |
| GPU | 1 MiB VRAM, 1024 × 512 16-bit words | Texture, CLUT and display share memory |
| SPU | 512 KiB sound RAM | Mixer, transfer, capture and reverb share memory |

## CPU timing and device events

The [scheduler](../src/machine.ts) keeps the single-clock path as the reference. During continuous firmware play, a failed DMA arbitration can establish a quiet interval through the clock before the next device event. CPU peripheral accesses invalidate it. Chopping deadlines, external ports with independent readiness and tracing keep ordinary arbitration. A blocked CPU can advance through bus wait clocks within that interval.

Within a quiet interval, a ready CPU with an empty write buffer and a free bus can execute cached integer instructions through the ordinary interpreter without repeating arbitration. An aligned `LW` in a cacheable RAM segment qualifies only if the issue clock and all four wait clocks fit. The interpreter still reads RAM and applies the load delay. A cache miss, fault, pending interrupt, interlock, peripheral access or partial transfer returns control to the scheduler. No extra state survives the interval.

The scheduler can count complete iterations of cached polling loops. The five-instruction `I_STAT` poll requires clear masked bits and an idle bus. A guarded countdown decrements a RAM word and compares a second RAM word with a threshold. The scheduler checks the actual cached instructions, register dependencies, RAM mirrors and timeout before advancing. Each group of four iterations preserves the write FIFO cursor. At least four more iterations execute normally to reproduce every FIFO slot before any device or host observation.

For a taken backward `BLTZ` or `BGEZ`, the scheduler can also observe a retry through the ordinary interpreter. It requires the same branch PC and integer registers, no pending load or branch delay slot at either endpoint, and no intervening device event or cache miss. Only integer operations, branches and aligned `LW` reads from cached RAM segments qualify. The scheduler counts whole repetitions at the observed clock and instruction cost through the last quiet clock. The next event and partial iteration run normally. The observation expires at every host return and stays outside version 1 snapshots.

## Drawing and display

- [Sony's hardware manual, chapter 3](https://psx.arthus.net/sdk/Psy-Q/DOCS/Devrefs/Hardware.pdf#page=27) describes the shared framebuffer, display modes and texture formats. The [GPU register notes](https://psx-spx.consoledev.net/graphicsprocessingunitgpu/) supply the packet encodings, masking rules and display ranges.
- The [GPU](../src/gpu.ts) accepts full words at GP0 and GP1. GP0 keeps incomplete primitives, polyline endpoints and transfer coordinates across calls. GP1 can cancel an incomplete transfer without erasing VRAM. GPU IRQ1 and the interrupt controller have separate acknowledgements.
- The [software rasterizer](../src/rasterizer.ts) draws directly into 1 MiB of 16-bit video memory. Triangle edge tests assign shared pixels to one triangle. Screen-space interpolation supplies color and UV. Textures use a 4-bit or 8-bit color lookup table (CLUT) or direct RGB555. Zero texels are transparent. Texture bit 15 controls blending on semi-transparent commands. Destination protection applies independently to each halfword. Fast fill ignores the mask.
- Each triangle row intersects the three edge inequalities with the clipping rectangle. Across that span, color and texture numerators advance by integer steps. For integer numerator `N` including the rounding bias and positive area `A`, `floor((N + 0.5) / A)` equals `floor(N / A)`. The half unit keeps the scaled value at least `0.5 / A` from either integer boundary. With area below 2²⁰ and 8-bit attributes, multiplying by the reciprocal stays safely within that margin.
- The four-bit span loop handles constant color modulation with an inactive texture window, no destination mask test and either opaque or additive drawing. It computes page and CLUT addresses once per triangle. Both are aligned to their widths. Every pixel reads its packed index and palette entry from live VRAM, so an earlier write in the same span can affect either read. The loop applies the signed dither bias before clamping, tests texel bit 15 before additive blending and applies the forced mask bit on write. Other cases use the general pixel path.
- [Scanout](../src/scanout.ts) samples a row on entry to its horizontal display interval. It expands RGB555 or reads contiguous RGB888 bytes starting at the selected VRAM word. Changes to VRAM after a row has been sampled affect later reads.
- In high-resolution interlace, [GPUSTAT bit 31](https://psx-spx.consoledev.net/dev/ps1/gpu/status-register/) tracks the parity of the source row and returns to the display origin's parity during vertical blank. With display enabled and GP0(E1h) bit 10 clear, [drawing skips that parity](https://psx-spx.consoledev.net/dev/ps1/gpu/misc/#draw-to-display-enable) for primitives and fast fills. This is separate from the destination mask bit.
- Progressive video reuses two buffers. Interlaced video keeps one extra field so the [renderer](../src/fieldRenderer.ts) can weave adjacent odd and even rows even if two fields finish in one host slice. On a new pair, the first field supplies both sets of rows. Blanking, incompatible dimensions and state restoration discard the display history. Snapshots still store the original individual fields.
- The scheduler carries an integer remainder between the 33,868,800 Hz CPU clock and 53,693,175 Hz board oscillator. The [video timing notes](https://psx-spx.consoledev.net/graphicsprocessingunitgpu/#gpu-timings) guide the 3,413-clock NTSC and 3,406-clock PAL line models. PAL mode retains the NTSC board oscillator. The horizontal divisor drives timer 0's pixel source. Horizontal blank clocks timer 1, and entry to vertical blank raises IRQ0.

## Sound, controllers and playback

[Sony's hardware manual, chapter 4](https://psx.arthus.net/sdk/Psy-Q/DOCS/Devrefs/Hardware.pdf#page=36) describes the sound unit, its 24 voices and private 512 KiB memory. The [SPU register notes](https://psx-spx.consoledev.net/soundprocessingunitspu/) and [DMA channel notes](https://psx-spx.consoledev.net/dmachannels/) supply register formats, FIFO sizes, transfer modes and example commands.

- [Sound RAM](../src/soundRam.ts) uses signed halfwords internally. One address unit covers eight bytes. The transfer cursor advances independently of the programmed start register. Manual writes and both directions of DMA4 use the same 32-halfword FIFO.
- The [SPU](../src/spu.ts) outputs a signed stereo pair and its CPU timestamp every 768 clocks. A coincident FIFO operation runs first. The four 512-sample capture rings store raw CD input and voices 1 and 3 after the envelope, before panning. Program RAM control to `0004` for the retail memory layout.

The [CD decoder](../src/cdAudio.ts) queues 588 stereo pairs per CD-DA sector. It decodes 4-bit and 8-bit XA, retains prediction history per channel and applies a seven-phase interpolation table from the [CD-XA notes](https://psx-spx.consoledev.net/cdromformat/). At 18.9 kHz it repeats each sample before interpolation. Emphasis and exact filter rounding remain open. The SPU consumes one pair every 768 clocks. Drive mute advances the queue. A seek or lid change discards old samples.

The [pad](../src/pad.ts) supports the [two-motor protocol](https://psx-spx.consoledev.net/controllersandmemorycards/) through commands 43h, 44h, 4Dh and 42h. The [browser](../src/player.ts) requires opt-in for guest vibration. It renews short pulses and releases them on pause, disconnection, stop or eject. Physical response depends on the browser and controller.

## Worker playback

[Boot](../src/bootPanel.ts) offers **Worker playback (experimental)** for continuous play. The [builder](../scripts/build-app.mjs) embeds a classic worker in both the preview and the standalone page. Each session creates a worker from a local Blob. The page keeps its URL valid until the worker acknowledges initialization or startup ends through failure, timeout or cancellation. WebKit can fetch the script after the constructor returns. The build needs no server, shared memory or WebAssembly.

The standby canvas already has a 2D context. The [page](../src/displayClient.ts) keeps it available and transfers a fresh canvas in the typed [`init` command](../src/displayProtocol.ts). The [worker](../src/displayWorker.ts) opens a 2D context, writes and reads back a test pixel, clears to black and replies `ready`. Next, `boot` supplies the selected program, [disc files](../src/browserDisc.ts) and card images. The worker opens its own sector reader and constructs one machine. Only after `booted` does the page replace the standby canvas. A rejected transfer, failed startup or timeout leaves the original path available.

Both paths use the same [machine runner](../src/machineRunner.ts). The page requests one slice of 564,480 CPU clocks at a time. Each `step` supplies controller samples and transfers a reusable buffer for 735 stereo pairs. A pending file read holds that slice open. The worker runs the CPU, GPU, DMA, timers, disc and SPU together and [draws completed fields](../src/fieldRenderer.ts) directly on its OffscreenCanvas. The reply returns the PCM buffer, first sample clock, machine clock, field count, presentation flag and pad feedback. RGB fields stay with the worker during ordinary play. The [page scheduler](../src/player.ts) checks Web Audio capacity before requesting more work. The [speaker queue](../src/audio.ts) schedules at most six blocks of 735 stereo pairs during play. When full, it wakes the player once on the next buffer completion. Clearing the queue cancels that wakeup. The scheduler permits only one pending timer or channel message.

At the start of each slice, the page samples both controller ports. Only the resulting button masks, stick positions and modes cross into the worker. The [controller setup](../src/padSetup.ts) tracks changes to each port until the reply arrives. A manual mode change or device reassignment invalidates that port’s old mode and motor reply. Restoring a state explicitly synchronizes both modes with the saved machine.

A pause silences audio and motors immediately. The page reports **Paused** after the outstanding slice settles. A pause counter invalidates that slice’s PCM and vibration even if the player resumes before the reply arrives. The [progress panel](../src/progress.ts) holds the pause through card replacement, disc changes and state operations, including identification of the disc and the storage transaction. Stop invalidates the session. A delayed reply cannot resume the next game. The worker sends changed 128-byte card frames to the [existing card store](../src/storage.ts). Snapshots use the [version 1 format](../src/state.ts) and remain bound to their program, media and card contents. Saving transfers copies of snapshot blocks. Loading leaves the page's Quick save available for reuse.

If a display or messaging fault leaves the worker responsive, `recover` requests the machine at a slice boundary. The page verifies the snapshot and redraws the last field with its interlace partner before switching to local execution. Presentation history travels separately from the save format. The initial canvas check allows two seconds. Boot and subsequent commands allow ten seconds per request. A worker that stops replying during play cannot supply its final state. The player stops, restores standby and tells the user how to resume from a save.

The [audio queue](../src/audio.ts) requests a 44.1 kHz context so adjacent blocks meet at their native rate. A browser that rejects this option gets another attempt at its default rate. Permission failures do not cause an automatic retry. The queue reserves 33.3 ms at startup and after an underrun. Web Audio never controls guest clocks.

In an offline Chrome test, splitting ten seconds of Neon Relay into 735-pair blocks yielded the same output as a continuous buffer to within one 16-bit step at 44.1 kHz. At 48 kHz, 403 individual channel samples differed by more than one step. This comparison measured the audio graph before speaker output.

## Disc transport and video

The [sector source](../src/disc.ts) numbers the first track's INDEX 01 as LBA zero, at absolute time `00:02:00`. File indices count stored sectors, while PREGAP and POSTGAP reserve positions without consuming bytes. The reader keeps the original 2,352 bytes of raw audio and data sectors, including both copies of a Mode 2 XA subheader. Cooked ISO reads synthesize sync and Mode 1 address bytes. Missing parity stays zero. Filesystem reads use at most 32 sectors per request.

The [drive](../src/cdrom.ts) accepts parameters and commands through indexed byte ports at `1F801800–1803`. Its response code and mask drive IRQ2. Reading the response and acknowledging the drive are separate operations. The main interrupt controller also has its own acknowledgement. After INT1, set BFRD to make the sector available to byte or halfword reads or [DMA3](../src/dma.ts). Normal payloads are 2,048 bytes. Whole-sector reads expose 2,340 bytes after sync.

Clearing BFRD drops the data request and rewinds the read position. Setting it again exposes the latest data sector from byte zero. A newer data sector takes precedence, while an interleaved XA sector routed to audio leaves the last data sector available. [Sony’s CXD1199AQ register descriptions](https://www.bitsavers.org/components/sony/_dataSheets/cxd-1199AQ_CD_ROM_Decoder.pdf#page=35) distinguish the host transfer from buffer storage. The rewind behavior follows [DuckStation’s BFRD handling](https://github.com/stenzek/duckstation/blob/bb256f23fa9e693d25d1d28a8da932a9e3df49ce/src/core/cdrom.cpp#L1266-L1286) and the local game trace.

Call `await machine.run(clocks)` with mounted media. A pending host read stalls the scheduler just before the delivery tick. A host delay cannot advance guest time. Opening the lid releases a blocked caller, cancels the transfer, clears buffered data and raises INT5. A late file read belongs to the discarded request. The [browser](../src/bootPanel.ts) checks a candidate disc or executable before replacing the previous view.

At 33,868,800 Hz, 75 and 150 sectors per second give exact periods of 451,584 and 225,792 clocks. The controller uses provisional command latencies based on the PSX-SPX measurements and estimates nonzero seek travel from distance. The model defers further responses until acknowledgement. It lacks a full drive buffer overrun model, physical subchannels, retries and error correction. GetID uses the North American target profile because ordinary images lack physical authentication data.

The [motion decoder](../src/mdec.ts) accepts run-length codes at `1F801820`. The guest supplies quantization tables and a signed scale matrix. Two matrix passes transform each 8×8 block. Monochrome output packs four or eight bits per pixel. Color mode combines Cr, Cb and four luma blocks into a 16×16 RGB555 or RGB888 tile. CPU reads follow quadrant order. DMA1 supplies raster rows. The 32-word input queue can pause DMA0 during a burst while DMA1 drains the result. See [PSX-SPX on MDEC](https://psx-spx.consoledev.net/macroblockdecodermdec/).

The 448 clocks per block, data request thresholds, empty-port value, transform rounding and integer color conversion are provisional.

## Cards and save states

[Storage](../src/storage.ts) keeps a separate raw image and revision per port. Incoming cards must be exactly 128 KiB with a valid MC header, directory checksums, allocation codes, sizes and non-overlapping live chains. Deleted blocks can retain old links. The validator cannot check each game's internal payload format. A guest may update a chain over several sector commands. The browser waits for a consistent directory before queuing the next whole image. Each IndexedDB write checks the previous revision inside its transaction. Import includes one rollback copy and swaps the mounted image only after commit. If storage is unavailable, export the session image before closing the page.

[Snapshot version 1](../src/state.ts) stores a checksummed directory and copied byte arrays using structured clone. It walks the local machine's sorted fields, keeps one copy per fixed backing buffer and handles variable-length CD FIFOs, frames and controller replies separately. A fresh machine retains its wired DMA ports, shared register views and callbacks. The loader restores pending bus grants, partial packets, decoder queues and deadlines, then reissues a pending sector read at its original address and deadline. The [player](../src/player.ts) pauses at a completed host slice before browser capture and drops queued audio and motor output.

The slot key combines the boot path, selected program or firmware checksum and the mounted track layout with CRC32 values for successive 2 MiB chunks of each backing file. The first slot operation scans the disc. Subsequent operations reuse that manifest for the same mount. CRC32 detects accidental changes. A different version, field layout, firmware, disc or card contents prevents loading. Card data, the BIOS ROM, host files, gamepad calibration and browser audio objects stay outside the snapshot. Treat states as build-specific and use whole-card exports for transfer.

## Live disc changes and BIOS storage

The [file picker](../src/main.ts) and drag-and-drop share one validation path. The mounted disc stays in place until the new image passes inspection. A newer request, eject, restore or stop invalidates an outstanding selection. The picker suspends a running session while it is open. A session paused before selection stays paused.

During play, the [boot panel](../src/bootPanel.ts) mounts the image on the existing CD controller at the current guest tick. Replacing a disc cancels the previous sector request and DMA3, clears the old data and audio stream and reports INT5 with bytes `14h, 08h`. The [shell-open flag](https://psx-spx.consoledev.net/cdromdrive/) remains set until Getstat observes a closed drive. A direct swap models this sequence without a measured mechanical delay. Explicit eject leaves the drive empty until insertion. The CPU, RAM, firmware, card connections and video timeline survive both operations.

The [progress panel](../src/progress.ts) keeps the boot profile and updates the mounted disc used to identify slots. Media changes wait for the user to finish an active card or save operation. After restoring a slot, subsequent saves still use the current disc. The version 1 snapshot layout stays unchanged.
