import { Bus, BusFault, type Registers } from "./bus.js";
import { WriteBuffer } from "./cache.js";
import { Cdrom } from "./cdrom.js";
import { Cpu } from "./cpu.js";
import { Dma } from "./dma.js";
import { Gpu } from "./gpu.js";
import { gteClocks } from "./gte.js";
import { Mdec } from "./mdec.js";
import { Sio0 } from "./sio.js";
import { Spu, spuBase } from "./spu.js";
import { Interrupts, Timers } from "./timers.js";

export interface Grant {
    tick: number;
    owner: "fetch" | "read" | "write" | "buffer" | "dma";
    address: number;
    cycles: number;
    channel?: number;
}

enum Phase { Ready, Fetch, Issue, Data }

// Fixed starting profile. The RAM timings come from Sony's Hardware manual,
// chapter 2. ROM and peripheral waits still need board-specific measurements.
const ramClocks = 4;
function wait(address: number) {
    const physical = address & 0x1fffffff;
    return physical < 0x800000 ? ramClocks : physical >= 0x1fc00000 ? 24 : 2;
}

// The countdown loop below makes three RAM reads. Its buffered word
// store drains in parallel with the first clock of the second load.
const countdownSteps = 14, countdownClocks = countdownSteps + 4 * ramClocks - 1;
const rs = (word: number) => word >>> 21 & 31;
const rt = (word: number) => word >>> 16 & 31;
const offset = (word: number) => word << 16 >> 16;
// REGIMM branches without link, with a negative displacement.
const retryBranch = (word: number) => (word & 0xfc1e8000) === 0x04008000;
const countdownBranch = (word: number) => (word & 0xfc1f8000) === 0x14008000;

export class Machine implements Registers {
    readonly bus: Bus;
    readonly cpu: Cpu;
    readonly irq: Interrupts;
    readonly timers: Timers;
    readonly dma: Dma;
    readonly cd: Cdrom;
    readonly mdec = new Mdec();
    post?: number;
    readonly gpu: Gpu;
    readonly sio: Sio0;
    readonly spu: Spu;
    readonly buffer = new WriteBuffer();
    tick = 0;
    trace?: (grant: Grant) => void;
    beforeInstruction?: (cpu: Cpu) => void;

    private phase = Phase.Ready;
    private opcode = 0;
    private address = 0;
    private store = false;
    private cached = false;
    private last = 0;
    private hiloReady = 0;
    private gteReady = 0;

    private owner: Grant["owner"] = "fetch";
    private remaining = 0;
    private channel = -1;
    private lastDrain = -1;

    constructor(rom: Uint8Array) {
        this.bus = new Bus(rom);
        this.cpu = new Cpu(this.bus);
        this.irq = new Interrupts(this.cpu.cop0);
        this.sio = new Sio0(this.irq);
        this.spu = new Spu(this.irq);
        this.timers = new Timers(this.irq);
        this.dma = new Dma(this.bus, this.irq);
        this.gpu = new Gpu(this.irq, this.timers);
        this.dma.channels[0].port = {
            eventDriven: true,
            ready: fromRam => fromRam && this.mdec.inputReady,
            write: data => this.mdec.write(data, this.tick)
        };
        this.dma.channels[1].port = {
            eventDriven: true,
            ready: fromRam => !fromRam && this.mdec.outputReady,
            read: () => this.mdec.read(this.tick, true)
        };
        this.dma.channels[2].port = this.gpu;
        this.cd = new Cdrom(this.irq, () => {
            this.dma.cancel(3);
            if (this.owner === "dma" && this.channel === 3) this.remaining = 0;
        });
        this.dma.channels[3].port = {
            eventDriven: true,
            ready: fromRam => this.cd.ready(fromRam),
            read: () => this.cd.dmaRead()
        };
        this.spu.cdInput = () => this.cd.decoder.sample(this.spu, this.cd.volume, this.cd.muted);
        const sound = this.spu.ram;
        this.dma.channels[4].port = {
            eventDriven: true,
            ready: fromRam => sound.ready(fromRam),
            read: () => sound.dmaRead(this.tick),
            write: value => sound.dmaWrite(value, this.tick)
        };
        this.bus.registers = this;
    }

    read(address: number, mask: number) {
        if (address === 0x1f801820) return this.mdec.read(this.tick);
        if (address === 0x1f801824) return this.mdec.status;
        if (address === 0x1f801800) return this.cd.read(mask);
        if (address >= 0x1f801000 && address <= 0x1f801020) return this.bus.memoryControl[(address & 63) >>> 2];
        if (address === 0x1f801060) return this.bus.memoryControl[9];
        if (address >= spuBase && address < spuBase + 0x280) return this.spu.read(address);
        if (address >= 0x1f801040 && address < 0x1f801050) return this.sio.read(address, mask, this.tick);
        if (address === 0x1f801810) return this.gpu.read();
        if (address === 0x1f801814) return this.gpu.status;
        if (address === 0x1f801070) return this.irq.status;
        if (address === 0x1f801074) return this.irq.mask;
        if (address >= 0x1f801080 && address < 0x1f801100) return this.dma.read(address);
        if (address >= 0x1f801100 && address < 0x1f801130 && (address & 15) !== 12) {
            this.timers.sync(this.tick);
            return this.timers.counters[(address >>> 4) & 3].read(address & 15, mask);
        }
        return undefined;
    }

    write(address: number, data: number, mask: number) {
        if (address === 0x1f801820 || address === 0x1f801824) {
            if (mask !== 0xffffffff) return false;
            if (address === 0x1f801820) this.mdec.write(data, this.tick);
            else this.mdec.control(data);
            return true;
        }
        if (address === 0x1f802040 && mask === 0xff00) {
            this.post = (data >>> 8) & 15;
            return true;
        }
        if (address === 0x1f801800) {
            this.cd.write(data, mask, this.tick);
            return true;
        }
        if ((address >= 0x1f801000 && address <= 0x1f801020) || address === 0x1f801060) {
            // Retain the firmware's device and DRAM configuration. Bus
            // waits still use the board profile rather than these latches.
            const index = address === 0x1f801060 ? 9 : (address & 63) >>> 2;
            const control = this.bus.memoryControl;
            control[index] = (control[index] & ~mask) | data;
            if (index === 0) control[0] = 0x1f000000 | (control[0] & 0xffffff);
            return true;
        }
        if (address >= spuBase && address < spuBase + 0x280) {
            this.spu.write(address, data, mask, this.tick);
            return true;
        }
        if (address >= 0x1f801040 && address < 0x1f801050) {
            this.sio.write(address, data, mask, this.tick);
            return true;
        }
        if (address === 0x1f801810 || address === 0x1f801814) {
            if (mask !== 0xffffffff) return false;
            if (address === 0x1f801810) this.gpu.write(data);
            else {
                this.syncVideo();
                this.gpu.control(data);
            }
            return true;
        }
        if (address === 0x1f801070 || address === 0x1f801074) this.irq.write(address, data, mask);
        else if (address >= 0x1f801080 && address < 0x1f801100) return this.dma.write(address, data, mask);
        else if (address >= 0x1f801100 && address < 0x1f801130 && (address & 15) !== 12) {
            this.syncVideo();
            this.timers.write((address >>> 4) & 3, address & 15, data, mask);
            this.gpu.scan.schedule();
        } else return false;
        return true;
    }

    private syncVideo() {
        this.timers.sync(this.tick);
        this.gpu.scan.sync(this.tick);
    }

    // No instruction or transfer may run past the requested deadline. All
    // state, including a partly filled cache line, survives a return to host.
    run(clocks: number, batchPolls = false): void | Promise<void> {
        if (!Number.isSafeInteger(clocks) || clocks < 0 || !Number.isSafeInteger(this.tick + clocks)) {
            throw new RangeError("Expected a nonnegative integer clock budget");
        }
        const end = this.tick + clocks;
        const batch = batchPolls && !this.trace && !this.bus.trace && !this.beforeInstruction;
        // Inclusive, local to this call. No DMA grant or device event can
        // occur in this interval unless the CPU accesses a peripheral.
        let quietThrough = 0, retry = false;
        while (this.tick < end) {
            if (this.tick < quietThrough && this.phase === Phase.Ready &&
                !retry && !this.remaining && !this.buffer.count) {
                this.cachedRun(quietThrough);
                if (this.tick === end) break;
            }
            if (this.tick < quietThrough) this.tick++;
            else {
                retry = false;
                const wait = this.clockDevices();
                if (wait) {
                    this.timers.sync(this.tick);
                    // Await run() when media is mounted. Resolve an aborted
                    // slice at its current tick instead of recycling its budget.
                    return wait.then(active => active ? this.run(end - this.tick, batchPolls) : undefined);
                }
            }
            if (this.phase === Phase.Ready) this.prepare();
            if (!this.remaining) {
                const channel = this.tick <= quietThrough ? -1 : this.dma.choose(this.tick);
                if (channel < 0 && this.tick > quietThrough && batch && this.dma.canWait(this.tick)) {
                    quietThrough = this.quietThrough(end);
                }
                if (channel >= 0 || this.buffer.count || this.phase === Phase.Fetch || this.phase === Phase.Data) {
                    if (this.phase !== Phase.Data || channel >= 0 || this.buffer.count) retry = false;
                    this.arbitrate(channel);
                }
            }
            if (this.phase === Phase.Issue) {
                if (retry || retryBranch(this.opcode)) {
                    retry = this.observeRetry(retry, quietThrough);
                }
                if (countdownBranch(this.opcode) && quietThrough - this.tick >= 8 * countdownClocks) {
                    retry = false;
                    this.batchCountdown(quietThrough);
                }
                this.issue(batchPolls ? end : 0);
            }
            if (this.remaining) {
                // A blocked fetch or data access cannot issue an instruction.
                // Preserve the final clock, including completion order at ties.
                if (this.remaining > 1 && this.tick < quietThrough &&
                    (this.phase === Phase.Fetch || this.phase === Phase.Data)) {
                    const skip = Math.min(this.remaining - 1, quietThrough - this.tick);
                    this.remaining -= skip;
                    this.tick += skip;
                }
                if (!--this.remaining) {
                    if (this.phase === Phase.Data && (this.address & 0x1fffffff) >= 0x1f801000) quietThrough = 0;
                    this.complete();
                }
            }
        }
        this.timers.sync(this.tick);
    }

    // Run the ordinary interpreter between hardware events while the bus is
    // free. Leave coprocessors, HI/LO, poll branches and misses to normal issue.
    private cachedRun(end: number) {
        const cpu = this.cpu, cache = this.bus.cache;
        if (cpu.cop0.interruptPending) return;
        const user = cpu.cop0.user;
        while (this.tick < end && cache.cacheable(cpu.pc, user)) {
            const word = cache.lookup(cpu.pc);
            if (word === undefined) return;
            const op = word >>> 26;
            if (op === 35) {
                // Only an uncontended, aligned RAM read that finishes inside
                // this interval. Allow one issue clock plus the full RAM wait.
                const address = (cpu.gpr[rs(word)] + offset(word)) >>> 0;
                if ((address & 0x1f800003) || !cache.cacheable(address, user) ||
                    cpu.cop0.isolated || end - this.tick <= ramClocks) return;
                this.address = address;
                this.owner = "read";
                this.store = false;
                this.tick += ramClocks;
            } else if (op >= 16 || (op === 0 && (word & 0x30) === 0x10) ||
                retryBranch(word) || countdownBranch(word)) return;
            this.cached = true;
            this.opcode = word;
            this.tick++;
            cpu.step(word);
            if (cpu.fault) return;
        }
    }

    private quietThrough(end: number) {
        return Math.min(end, this.cd.next - 1, this.spu.next - 1, this.mdec.next - 1,
            this.sio.next - 1, this.gpu.scan.next - 1, this.timers.next - 1);
    }

    private clockDevices() {
        if (this.tick + 1 === this.cd.next) {
            const wait = this.cd.waiting(this.tick + 1);
            if (wait) return wait;
            this.tick++;
            this.cd.advance(this.tick);
        } else {
            this.tick++;
        }
        if (this.tick === this.spu.next) this.spu.advance(this.tick);
        if (this.tick === this.mdec.next) this.mdec.advance(this.tick);
        if (this.tick === this.sio.next) this.sio.advance(this.tick);
        if (this.tick === this.gpu.scan.next) this.syncVideo();
        else if (this.tick === this.timers.next) this.timers.sync(this.tick);
        return undefined;
    }

    private prepare() {
        const cpu = this.cpu, cache = this.bus.cache, pc = cpu.pc;
        this.beforeInstruction?.(cpu);
        if (cpu.cop0.interruptPending) {
            cpu.step();
            return;
        }
        this.cached = cache.cacheable(pc, cpu.cop0.user);
        if (this.cached) {
            const word = cache.lookup(pc);
            if (word !== undefined) {
                this.opcode = word;
                this.phase = Phase.Issue;
                return;
            }
        }
        this.address = this.cached ? cache.first(pc) : pc;
        this.last = this.cached ? cache.last(pc, this.address) : pc;
        this.phase = Phase.Fetch;
    }

    // Scratch only. A candidate never survives a run boundary, device clock
    // or cache miss. Always execute one full iteration before counting more.
    #retry = { pc: 0, tick: 0, steps: 0, registers: new Uint32Array(32) };

    private observeRetry(active: boolean, end: number) {
        const cpu = this.cpu, word = this.opcode, op = word >>> 26;
        if (cpu.fault) return false;
        if (!retryBranch(word)) {
            // Only integer work, branches and aligned cached RAM loads.
            // Exclude stores, HI/LO, coprocessors and all peripheral reads.
            if (op === 35) {
                const address = (cpu.gpr[rs(word)] + offset(word)) >>> 0;
                return !(address & 0x1f800003) && this.bus.cache.cacheable(address, cpu.cop0.user);
            }
            if (op) return op < 16;
            const fn = word & 63;
            return fn <= 9 || (fn >= 32 && fn <= 43);
        }
        // Taken backward BLTZ/BGEZ with no pending load or branch delay slot.
        // Near a deadline the probe would cost more than a short retry.
        if (end - this.tick < 32 || !this.cached || this.remaining || this.buffer.count ||
            cpu.cop0.isolated || cpu.cop0.interruptPending || cpu.loadReg ||
            cpu.branchPC !== undefined || cpu.nextPC !== cpu.pc + 4 ||
            (cpu.gpr[rs(word)] >>> 31) === rt(word) || this.bus.cache.lookup(cpu.pc) !== word) return false;
        const loop = this.#retry;
        if (active && loop.pc === cpu.pc) {
            // No state outside the integer registers could change the next
            // iteration. All cache hits and RAM waits repeat at the same cost.
            for (let i = 0; i < 32; i++) {
                if (loop.registers[i] !== cpu.gpr[i]) return false;
            }
            const period = this.tick - loop.tick;
            const repeats = Math.floor((end - this.tick) / period);
            this.tick += repeats * period;
            cpu.tick += repeats * (cpu.tick - loop.steps);
            return false;
        }
        loop.pc = cpu.pc;
        loop.tick = this.tick;
        loop.steps = cpu.tick;
        loop.registers.set(cpu.gpr);
        return true;
    }

    // A cached LHU/LW I_STAT, NOP, ANDI, BEQZ back, NOP loop returns to
    // the very same register and pipeline state while its flags stay clear.
    // Count only complete iterations before the next possible observation.
    private batchInterruptPoll(end: number, word: number) {
        const cpu = this.cpu, pc = cpu.pc, cache = this.bus.cache;
        const reg = (word >>> 16) & 31;
        if (!reg || reg === ((word >>> 21) & 31) || cpu.gpr[reg] || cpu.branchPC !== undefined ||
            cpu.nextPC !== pc + 4 || cpu.loadReg || cpu.fault || this.remaining || this.buffer.count ||
            !this.dma.idle || this.trace || this.bus.trace || !this.cached || !cache.cacheable(pc + 16, cpu.cop0.user)) return;
        const and = cache.lookup(pc + 8);
        if (and === undefined || (and >>> 16) !== (0x3000 | reg << 5 | reg) ||
            (this.irq.status & and & 65535) || cache.lookup(pc + 4) !== 0 ||
            cache.lookup(pc + 12) !== (0x1000fffc | reg << 21) || cache.lookup(pc + 16) !== 0) return;
        const period = 5 + wait(0x1f801070);
        const loops = Math.floor((this.quietThrough(end) - this.tick) / period);
        this.tick += loops * period;
        cpu.tick += loops * 5;
    }

    // BNEZ back to a guarded RAM countdown. Both delay slots are NOPs.
    // A non-taken guard leaves the loop through the ordinary interpreter.
    private batchCountdown(end: number) {
        const cpu = this.cpu, pc = cpu.pc, reg = rs(this.opcode);
        const start = pc + 4 + 4 * offset(this.opcode);
        const cache = this.bus.cache, user = cpu.cop0.user;
        if (!reg || cpu.gpr[0] || !cpu.gpr[reg] || cpu.branchPC !== undefined || cpu.nextPC !== pc + 4 ||
            cpu.loadReg || cpu.cop0.isolated || cpu.cop0.interruptPending || this.remaining || this.buffer.count ||
            start < 0 || start + 32 > pc - 16 || !this.cached || !cache.cacheable(start, user) ||
            !cache.cacheable(pc + 4, user) || cache.lookup(pc) !== this.opcode || cache.lookup(pc + 4) !== 0) return;

        // LW / NOP / ADDIU -1 / SW / LW / NOP / BNE to check / NOP
        const load = cache.lookup(start), guard = cache.lookup(start + 24);
        if (load === undefined || load >>> 26 !== 35 || rt(load) !== reg ||
            rs(load) === reg || cache.lookup(start + 4) !== 0 ||
            cache.lookup(start + 8) !== (0x2400ffff | reg << 21 | reg << 16) ||
            cache.lookup(start + 12) !== load + 0x20000000 || cache.lookup(start + 16) !== load ||
            cache.lookup(start + 20) !== 0 || guard === undefined || guard >>> 21 !== (5 << 5 | reg) ||
            rt(guard) === reg || start + 28 + 4 * offset(guard) !== pc - 16 ||
            cache.lookup(start + 28) !== 0) return;

        // LUI / LW / NOP / SLT / BNEZ back / NOP
        const upper = cache.lookup(pc - 16), lower = cache.lookup(pc - 12), test = cache.lookup(pc - 4);
        if (upper === undefined || upper >>> 16 !== (0x3c00 | reg) ||
            lower === undefined || lower >>> 16 !== (0x8c00 | reg << 5 | reg) || cache.lookup(pc - 8) !== 0 ||
            test === undefined || (test & ~0x1f0000) !== (reg << 21 | reg << 11 | 42) ||
            rt(test) === reg) return;

        // Distinct aligned words in cached RAM, including its physical mirrors.
        const address = (cpu.gpr[rs(load)] + offset(load)) >>> 0;
        const flag = ((upper << 16) + offset(lower)) >>> 0;
        if (((address | flag) & 0x1f800000) || !cache.cacheable(address, user) || !cache.cacheable(flag, user) ||
            !((address ^ flag) & 0x1fffff) || (this.bus.read(flag, 4, user) | 0) >= (cpu.gpr[rt(test)] | 0)) return;
        const count = this.bus.read(address, 4, user);
        const beforeExit = (count - cpu.gpr[rt(guard)] - 1) >>> 0;
        // Leave four complete iterations to reproduce every write FIFO entry,
        // and skip a multiple of four to preserve the FIFO cursor.
        const loops = (Math.min(beforeExit, Math.floor((end - this.tick) / countdownClocks)) & ~3) - 4;
        if (loops < 4) return;
        this.bus.write(address, 4, count - loops, user);
        this.tick += loops * countdownClocks;
        cpu.tick += loops * countdownSteps;
    }

    private issue(pollLimit: number) {
        const cpu = this.cpu, word = this.opcode, op = word >>> 26;
        let queue = false;
        const copMemory = op === 0x32 || op === 0x3a;
        if (op === 0x12 || copMemory) {
            const rs = (word >>> 21) & 31;
            if (!(cpu.cop0.status & 0x40000000)) {
                cpu.step(word); // CU2 is checked before alignment or bus access.
                this.phase = Phase.Ready;
                return;
            }
            // Independent integer work and input writes can overlap the GTE.
            // A consumer, store or new operation must wait for its result.
            if (op === 0x3a || (op === 0x12 && (rs === 0 || rs === 2 || rs >= 16))) {
                if (this.tick < this.gteReady) return;
                if (op === 0x12 && rs >= 16) this.gteReady = this.tick + gteClocks(word);
            }
        }
        if (op === 0) {
            const fn = word & 63;
            if ((fn >= 16 && fn <= 19) || (fn >= 24 && fn <= 27)) {
                if (this.tick < this.hiloReady) return;
                if (fn >= 24) {
                    const rs = cpu.gpr[(word >>> 21) & 31];
                    const magnitude = fn === 24 && rs >= 0x80000000 ? ~rs : rs;
                    this.hiloReady = this.tick + (fn >= 26 ? 36 : magnitude < 0x800 ? 6 : magnitude < 0x100000 ? 9 : 13);
                }
            }
        } else if (!cpu.cop0.isolated && (copMemory || (op >= 32 && op <= 38) || (op >= 40 && op <= 43) || op === 46)) {
            const address = (cpu.gpr[(word >>> 21) & 31] + (word << 16 >> 16)) >>> 0;
            const physical = address & 0x1fffffff;
            if (pollLimit && physical === 0x1f801070 && (op === 37 || op === 35) &&
                (address < 0x20000000 || (address >= 0x80000000 && address < 0xc0000000 && !cpu.cop0.user))) {
                this.batchInterruptPoll(pollLimit, word);
            }
            const alignment = copMemory || op === 35 || op === 43 ? 3 : op === 33 || op === 37 || op === 41 ? 1 : 0;
            // Local SRAM and cache control never request the external bus.
            const local = physical >= 0x1f800000 && physical < 0x1f800400 || address >= 0xfffe0000;
            if (!local && !(address & alignment) && !(cpu.cop0.user && address >= 0x80000000)) {
                this.store = op >= 40 && op !== 0x32;
                queue = this.store && physical < 0x800000 &&
                    (address < 0x20000000 || address >= 0x80000000 && address < 0xa0000000);
                if (!queue) {
                    this.address = (op === 34 || op === 38 || op === 42 || op === 46) ? (address & ~3) >>> 0 : address;
                    this.phase = Phase.Data;
                    return;
                }
                if (this.buffer.count === 4) return;
            }
        }
        cpu.step(word, queue ? this.buffer : undefined);
        this.phase = Phase.Ready;
    }

    private arbitrate(channel: number) {
        const buffered = this.buffer.count > 0;
        const pending = this.phase === Phase.Fetch || this.phase === Phase.Data;
        let address = this.address;
        if (channel !== -1) {
            this.channel = channel;
            this.owner = "dma";
            this.remaining = this.dma.begin(channel);
            address = this.dma.channels[channel].cursor;
        } else if (buffered) {
            // Drain ahead of external CPU reads, including all KSEG1 traffic.
            this.owner = "buffer";
            address = this.buffer.address;
            this.remaining = this.buffer.grant(this.lastDrain === this.tick - 1);
        } else if (pending) {
            this.owner = this.phase === Phase.Fetch ? "fetch" : this.store ? "write" : "read";
            this.remaining = wait(address);
        } else return;
        if (this.trace) {
            const extra = this.owner === "fetch" ? (this.last - address) / 4 : 0;
            this.trace({ tick: this.tick, owner: this.owner, address, cycles: this.remaining + extra,
                channel: channel < 0 ? undefined : channel });
        }
    }

    private complete() {
        switch (this.owner) {
            case "dma": return this.dma.finish(this.channel, this.tick);
            case "buffer":
                this.lastDrain = this.tick;
                return this.buffer.drain(this.bus);
            case "read": case "write":
                this.cpu.step(this.opcode);
                this.phase = Phase.Ready;
                return;
            case "fetch": {
                let word: number;
                try {
                    word = this.bus.fetchWord(this.address, this.cpu.cop0.user);
                } catch (error) {
                    if (!(error instanceof BusFault)) throw error;
                    this.cpu.step(error);
                    this.phase = Phase.Ready;
                    return;
                }
                if (this.address === this.cpu.pc) this.opcode = word;
                if (this.cached) this.bus.cache.fill(this.address, word);
                if (this.address !== this.last) {
                    this.address += 4;
                    this.remaining = 1;
                } else this.phase = Phase.Issue;
            }
        }
    }
}
