// Typed boundary between the page and the worker that owns the machine and canvas.
import type { Controls, Position, Program, Slice } from "./machineRunner.js";
import type { Snapshot } from "./state.js";

export type Command =
    | { type: "init"; canvas: OffscreenCanvas }
    | { type: "boot"; program: Program; files?: File[]; cards: Uint8Array[] }
    | { type: "step"; controls: Controls; pcm: Int16Array<ArrayBuffer> }
    | { type: "mount"; files?: File[] }
    | { type: "save"; profile: string }
    | { type: "restore"; profile: string; state: Snapshot }
    | { type: "recover" };

export type Reply =
    | { type: "ready" | "booted" | "mounted" }
    | { type: "slice"; result: Slice }
    | { type: "saved"; state: Snapshot }
    | { type: "restored"; position: Position }
    | { type: "recovery"; state: Snapshot; weave?: boolean; opposite?: Uint8Array }
    | { type: "failed"; message: string };

export type Notification =
    | { type: "lost" }
    | { type: "card"; port: number; offset: number; bytes: Uint8Array };

export const recoveryProfile = "worker-handoff";
