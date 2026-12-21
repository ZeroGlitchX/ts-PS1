// Run the machine, sector reads and final scanout together on a dedicated worker.
import { openFiles } from "./browserDisc.js";
import { recoveryProfile, type Command, type Notification, type Reply } from "./displayProtocol.js";
import { fieldRenderer } from "./fieldRenderer.js";
import { MachineRunner, startProgram, type Draw } from "./machineRunner.js";

let draw: Draw | undefined, runner: MachineRunner | undefined;
let lost = false;

function reply(message: Reply | Notification, transfer: Transferable[] = []) {
    self.postMessage(message, { transfer });
}

function displayLost() {
    if (!lost) reply({ type: "lost" });
    lost = true;
}

function initialize(canvas: OffscreenCanvas): Draw {
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Cannot initialize display");
    const test = context.createImageData(1, 1);
    test.data.set([0, 255, 0, 255]);
    context.putImageData(test, 0, 0);
    if (context.getImageData(0, 0, 1, 1).data[1] !== 255) throw new Error("Display test failed");
    const render = fieldRenderer(context);
    render();
    canvas.addEventListener("contextlost", displayLost);
    return (field, opposite) => {
        if (lost) return;
        try { render(field, opposite); }
        catch { displayLost(); }
    };
}

async function execute(data: Command) {
    if (data.type === "init" && !draw) {
        draw = initialize(data.canvas);
        return reply({ type: "ready" });
    }
    if (data.type === "boot" && draw && !runner) {
        const disc = data.files && await openFiles(data.files);
        const game = await startProgram(data.program, disc);
        game.sio.cards.forEach((card, port) => {
            const image = data.cards[port];
            card.mount(image, offset => {
                const bytes = image.slice(offset, offset + 128);
                reply({ type: "card", port, offset, bytes }, [bytes.buffer]);
            });
        });
        runner = new MachineRunner(game, data.program.kind === "firmware" ? "firmware" : "direct", draw);
        return reply({ type: "booted" });
    }
    if (!runner) throw new Error("Worker machine is unavailable.");
    switch (data.type) {
        case "step": {
            const result = await runner.step(data.controls, data.pcm);
            return reply({ type: "slice", result }, [result.pcm.buffer]);
        }
        case "mount":
            runner.mount(data.files && await openFiles(data.files));
            return reply({ type: "mounted" });
        case "restore":
            return reply({ type: "restored", position: await runner.restore(data.profile, data.state) });
        case "save":
        case "recover": {
            const state = await runner.save(data.type === "save" ? data.profile : recoveryProfile);
            // These blocks are copies. Never detach any part of the running machine.
            const transfer = state.blocks.map(block => block.buffer as ArrayBuffer);
            if (data.type === "save") return reply({ type: "saved", state }, transfer);
            const { last, opposite } = runner.scan;
            return reply({ type: "recovery", state, weave: last?.weave, opposite: opposite?.pixels }, transfer);
        }
        default: throw new Error("Unexpected worker command.");
    }
}

// The page waits for a reply before issuing another command, including
// during asynchronous sector reads. Never run overlapping clock budgets.
self.addEventListener("messageerror", () => reply({ type: "failed", message: "Unreadable worker request." }));
self.onmessage = ({ data }: MessageEvent<Command>) => {
    void execute(data).catch(error => reply({ type: "failed",
        message: error instanceof Error ? error.message : "Worker request failed." }));
};
