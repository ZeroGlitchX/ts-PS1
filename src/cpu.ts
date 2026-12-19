import { Bus, BusFault, hex } from "./bus.js";
import { bootVector, Cop0, Exception, Trap } from "./cop0.js";
import { Gte } from "./gte.js";

export class CpuStop extends Error {
    constructor(readonly tick: number, readonly pc: number, readonly opcode: number | undefined,
        reason: string, readonly address?: number) {
        super("CPU tick " + tick + " PC " + hex(pc) + (opcode === undefined ? "" : " opcode " + hex(opcode)) +
            " — " + reason);
    }
}

export interface Fault {
    tick: number;
    pc: number;
    opcode: number | undefined;
    code: Exception;
    address?: number;
    message?: string;
}

export class Cpu {
    readonly gpr = new Uint32Array(32);
    readonly cop0 = new Cop0();
    readonly gte = new Gte();
    hi = 0;
    lo = 0;
    pc = bootVector;
    nextPC = bootVector + 4;
    branchPC: number | undefined;
    branchTaken = false;
    loadReg = 0;
    loadValue = 0;
    tick = 0;
    fault: Fault | undefined;

    // Staged effects of the current instruction, distinct from its predecessor.
    private dest = 0;
    private value = 0;
    private delayed = false;
    private branch = false;
    private target: number | undefined;

    constructor(readonly bus: Bus) {}

    reset() {
        this.gpr.fill(0);
        this.cop0.reset();
        this.gte.reset();
        this.pc = bootVector;
        this.nextPC = this.pc + 4;
        this.branchPC = undefined;
        this.branchTaken = false;
        this.hi = this.lo = this.tick = this.loadReg = this.loadValue = 0;
        this.fault = undefined;
    }

    // Standalone steps include a fetch. The scheduler supplies an already
    // fetched word and samples interrupts only between instructions.
    step(fetched?: number | BusFault, stores?: Pick<Bus, "write">): number | undefined {
        let opcode: number | undefined;
        this.dest = 0;
        this.delayed = this.branch = false;
        this.target = undefined;
        this.fault = undefined;
        try {
            if (fetched instanceof BusFault) throw fetched;
            if (fetched === undefined && this.cop0.interruptPending) throw new Trap(Exception.Interrupt);
            opcode = fetched ?? this.bus.fetch(this.pc, this.cop0.user);
            this.execute(opcode, stores);
        } catch (error) {
            if (error instanceof Trap) {
                this.exception(error, opcode);
            } else if (error instanceof BusFault) {
                if (error.kind === "unsupported") {
                    throw new CpuStop(this.tick, this.pc, opcode, error.message, error.address);
                }
                let code: Exception;
                if (error.kind === "address") {
                    this.cop0.badVaddr = error.address;
                    code = error.access === "write" ? Exception.AddressStore : Exception.AddressLoad;
                } else {
                    code = error.access === "fetch" ? Exception.BusFetch : Exception.BusData;
                }
                this.exception(new Trap(code), opcode, error);
            } else throw error;
            return opcode;
        }

        // Both operands have already been read. A younger write (including
        // another pending load to the same register) supersedes the old one.
        if (this.loadReg && this.loadReg !== this.dest) this.gpr[this.loadReg] = this.loadValue;
        if (this.dest && !this.delayed) this.gpr[this.dest] = this.value;
        this.loadReg = this.delayed ? this.dest : 0;
        this.loadValue = this.loadReg ? this.value >>> 0 : 0;

        this.branchPC = this.branch ? this.pc : undefined;
        this.branchTaken = this.target !== undefined;
        this.pc = this.nextPC;
        this.nextPC = this.target ?? ((this.pc + 4) >>> 0);
        this.tick++;
        return opcode;
    }

    private exception(trap: Trap, opcode: number | undefined, busFault?: BusFault) {
        this.fault = { tick: this.tick, pc: this.pc, opcode, code: trap.code,
            address: busFault?.address, message: busFault?.message };
        if (this.loadReg) this.gpr[this.loadReg] = this.loadValue;
        this.loadReg = this.loadValue = 0;
        this.pc = this.cop0.enter(trap, this.pc, this.branchPC, this.branchTaken, this.nextPC);
        this.nextPC = this.pc + 4;
        this.branchPC = undefined;
        this.branchTaken = false;
        this.tick++;
    }

    private write(reg: number, value: number, delayed = false) {
        this.dest = reg;
        this.value = value;
        this.delayed = delayed;
    }

    private checked(reg: number, signed: number) {
        if (signed < -0x80000000 || signed > 0x7fffffff) throw new Trap(Exception.Overflow);
        this.write(reg, signed);
    }

    private jump(address: number, taken = true) {
        this.branch = true;
        if (taken) this.target = address >>> 0;
    }

    private multiply(a: number, b: number, signed: boolean) {
        // Split the product so every intermediate integer fits exactly in
        // a JS number. The low half of a signed product is identical.
        const al = a & 0xffff, ah = a >>> 16, bl = b & 0xffff, bh = b >>> 16;
        const middle = (al * bl >>> 16) + ah * bl + al * bh;
        let high = ah * bh + Math.floor(middle / 0x10000);
        if (signed && a >= 0x80000000) high -= b;
        if (signed && b >= 0x80000000) high -= a;
        this.hi = high >>> 0;
        this.lo = Math.imul(a, b) >>> 0;
    }

    private divide(a: number, b: number) {
        if (!b) {
            this.hi = a >>> 0;
            this.lo = a < 0 ? 1 : 0xffffffff;
        } else {
            // Truncation and wrapping also give INT_MIN / -1 = INT_MIN.
            this.lo = (a / b) >>> 0;
            this.hi = (a % b) >>> 0;
        }
    }

    private special(op: number, a: number, b: number) {
        const rd = (op >>> 11) & 31, shift = (op >>> 6) & 31;
        switch (op & 63) {
            case 0x00: return this.write(rd, b << shift);
            case 0x02: return this.write(rd, b >>> shift);
            case 0x03: return this.write(rd, b >> shift);
            case 0x04: return this.write(rd, b << a);
            case 0x06: return this.write(rd, b >>> a);
            case 0x07: return this.write(rd, b >> a);
            case 0x08: return this.jump(a);
            case 0x09: this.write(rd, this.pc + 8); return this.jump(a);
            case 0x0c: throw new Trap(Exception.Syscall);
            case 0x0d: throw new Trap(Exception.Break);
            case 0x10: return this.write(rd, this.hi);
            case 0x11: this.hi = a; return;
            case 0x12: return this.write(rd, this.lo);
            case 0x13: this.lo = a; return;
            case 0x18: return this.multiply(a, b, true);
            case 0x19: return this.multiply(a, b, false);
            case 0x1a: return this.divide(a | 0, b | 0);
            case 0x1b: return this.divide(a, b);
            case 0x20: return this.checked(rd, (a | 0) + (b | 0));
            case 0x21: return this.write(rd, a + b);
            case 0x22: return this.checked(rd, (a | 0) - (b | 0));
            case 0x23: return this.write(rd, a - b);
            case 0x24: return this.write(rd, a & b);
            case 0x25: return this.write(rd, a | b);
            case 0x26: return this.write(rd, a ^ b);
            case 0x27: return this.write(rd, ~(a | b));
            case 0x2a: return this.write(rd, Number((a | 0) < (b | 0)));
            case 0x2b: return this.write(rd, Number(a < b));
            default: throw new Trap(Exception.Reserved);
        }
    }

    private execute(op: number, stores?: Pick<Bus, "write">) {
        const primary = op >>> 26, rs = (op >>> 21) & 31, rt = (op >>> 16) & 31;
        const a = this.gpr[rs], b = this.gpr[rt], imm = op << 16 >> 16;
        const relative = this.pc + 4 + imm * 4;
        if (primary >= 0x10 && primary <= 0x13 && rs === 8) {
            // BCz requires CUz even for COP0 in kernel mode. All four
            // condition inputs are low, including the GTE's.
            this.cop0.checkEnabled(primary & 3);
            return this.jump(relative, !(rt & 1));
        }
        switch (primary) {
            case 0x00: return this.special(op, a, b);
            case 0x01:
                // REGIMM tests the old rs even when linking through rs = ra.
                if (rt === 16 || rt === 17) this.write(31, this.pc + 8);
                return this.jump(relative, (rt & 1) ? (a | 0) >= 0 : (a | 0) < 0);
            case 0x02: case 0x03:
                if (primary === 3) this.write(31, this.pc + 8);
                return this.jump(((this.pc + 4) & 0xf0000000) | ((op & 0x03ffffff) << 2));
            case 0x04: return this.jump(relative, a === b);
            case 0x05: return this.jump(relative, a !== b);
            case 0x06: return this.jump(relative, (a | 0) <= 0);
            case 0x07: return this.jump(relative, (a | 0) > 0);
            case 0x08: return this.checked(rt, (a | 0) + imm);
            case 0x09: return this.write(rt, a + imm);
            case 0x0a: return this.write(rt, Number((a | 0) < imm));
            case 0x0b: return this.write(rt, Number(a < (imm >>> 0)));
            case 0x0c: return this.write(rt, a & (op & 0xffff));
            case 0x0d: return this.write(rt, a | (op & 0xffff));
            case 0x0e: return this.write(rt, a ^ (op & 0xffff));
            case 0x0f: return this.write(rt, imm << 16);
            case 0x10: {
                const rd = (op >>> 11) & 31;
                if ((rs === 0 || rs === 4) && rd >= 16) {
                    throw new CpuStop(this.tick, this.pc, op, "Unmodeled COP0 register " + rd);
                }
                if (this.cop0.user) this.cop0.checkEnabled(0);
                if (rs === 0) return this.write(rt, this.cop0.read(rd), true);
                if (rs === 4) return this.cop0.write(rd, b);
                if (op === 0x42000010) return this.cop0.rfe();
                throw new Trap(Exception.Reserved);
            }
            case 0x30: case 0x38: throw new Trap(Exception.Coprocessor, 0);
            case 0x12: {
                this.cop0.checkEnabled(2);
                const rd = (op >>> 11) & 31;
                switch (rs) {
                    case 0: return this.write(rt, this.gte.read(rd), true);
                    case 2: return this.write(rt, this.gte.readControl(rd), true);
                    case 4: return this.gte.write(rd, b);
                    case 6: return this.gte.writeControl(rd, b);
                }
                if (rs < 16) throw new Trap(Exception.Reserved);
                if (!this.gte.command(op)) throw new CpuStop(this.tick, this.pc, op, "Unknown GTE command");
                return;
            }
            case 0x32: case 0x3a:
                this.cop0.checkEnabled(2);
                return this.memory(primary, op, (a + imm) >>> 0, rt, b, stores);
            case 0x11: case 0x13:
            case 0x31: case 0x33:
            case 0x39: case 0x3b: {
                const cop = primary & 3;
                this.cop0.checkEnabled(cop);
                const address = primary <= 0x13 ? undefined : (a + imm) >>> 0;
                throw new CpuStop(this.tick, this.pc, op, "COP" + cop + " is not implemented" +
                    (address === undefined ? "" : " at " + hex(address)), address);
            }
            case 0x20: case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26:
            case 0x28: case 0x29: case 0x2a: case 0x2b: case 0x2e:
                return this.memory(primary, op, (a + imm) >>> 0, rt, b, stores);
            default: throw new Trap(Exception.Reserved);
        }
    }

    private memory(primary: number, op: number, address: number, rt: number, value: number,
        stores?: Pick<Bus, "write">) {
        const user = this.cop0.user;
        if (this.cop0.isolated && !this.bus.cache.enabled) {
            throw new CpuStop(this.tick, this.pc, op, "Isolated cache access at " + hex(address), address);
        }
        const bus = this.cop0.isolated ? this.bus.cache : this.bus;
        const sink = stores ?? bus;
        switch (primary) {
            case 0x32: return this.gte.write(rt, bus.read(address, 4, user));
            case 0x3a: return sink.write(address, 4, this.gte.read(rt), user);
            case 0x20: return this.write(rt, bus.read(address, 1, user) << 24 >> 24, true);
            case 0x21: return this.write(rt, bus.read(address, 2, user) << 16 >> 16, true);
            case 0x23: return this.write(rt, bus.read(address, 4, user), true);
            case 0x24: return this.write(rt, bus.read(address, 1, user), true);
            case 0x25: return this.write(rt, bus.read(address, 2, user), true);
            case 0x28: return sink.write(address, 1, value, user);
            case 0x29: return sink.write(address, 2, value, user);
            case 0x2b: return sink.write(address, 4, value, user);
        }
        const aligned = (address & ~3) >>> 0;
        const shift = (address & 3) * 8;
        if (primary === 0x2a) return sink.write(aligned, 4, value >>> (24 - shift), user, 0xffffffff >>> (24 - shift));
        if (primary === 0x2e) return sink.write(aligned, 4, value << shift, user, (0xffffffff << shift) >>> 0);

        // LWL/LWR alone forward a pending load to their merge operand.
        const old = this.loadReg === rt ? this.loadValue : value;
        const word = bus.read(aligned, 4, user);
        const result = primary === 0x22 ?
            (old & (0x00ffffff >>> shift)) | (word << (24 - shift)) :
            (old & (0xffffff00 << (24 - shift))) | (word >>> shift);
        this.write(rt, result, true);
    }
}
