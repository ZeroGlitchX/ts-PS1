export enum Exception {
    Interrupt = 0, AddressLoad = 4, AddressStore = 5, BusFetch = 6, BusData = 7,
    Syscall = 8, Break = 9, Reserved = 10, Coprocessor = 11, Overflow = 12
}

// Internal signal. The CPU drains any older load before entering the handler.
export class Trap {
    constructor(readonly code: Exception, readonly coprocessor = 0) {}
}

export const bootVector = 0xbfc00000;
const bev = 1 << 22;

export class Cop0 {
    status = bev;
    cause = 0;
    epc = 0;
    badVaddr = 0;
    target = 0;
    private readonly debug = new Uint32Array(12);

    reset() {
        this.status = bev;
        this.cause = this.epc = this.badVaddr = this.target = 0;
        this.debug.fill(0);
    }

    get user() { return !!(this.status & 2); }
    get isolated() { return !!(this.status & 0x10000); }
    get interruptPending() { return !!((this.status & 1) && (this.status & this.cause & 0xff00)); }

    checkEnabled(cop: number) {
        if (!(this.status & (0x10000000 << cop))) throw new Trap(Exception.Coprocessor, cop);
    }

    read(index: number) {
        switch (index) {
            case 3: case 5: case 7: case 9: case 11: return this.debug[index];
            case 6: return this.target;
            case 8: return this.badVaddr;
            case 12: return this.status;
            case 13: return this.cause;
            case 14: return this.epc;
            case 15: return 2;
            default: throw new Trap(Exception.Reserved);
        }
    }

    write(index: number, value: number) {
        switch (index) {
            // Retain debugger registers without implementing break comparators yet.
            case 3: case 5: case 7: case 9: case 11: this.debug[index] = value; break;
            case 6: case 8: case 14: case 15: break;
            // SR bits 6–7, 20–21 and 23–27 read back zero on the PS1.
            case 12: this.status = (value & 0xf04fff3f) >>> 0; break;
            case 13: this.cause = ((this.cause & ~0x300) | (value & 0x300)) >>> 0; break;
            default: throw new Trap(Exception.Reserved);
        }
    }

    enter(trap: Trap, pc: number, branchPC: number | undefined, taken: boolean, target: number) {
        let cause = (this.cause & 0xff00) | (trap.code << 2) | (trap.coprocessor << 28);
        this.epc = branchPC ?? pc;
        if (branchPC !== undefined) {
            cause |= 0x80000000; // BD also applies to an untaken branch.
            if (taken) {
                cause |= 0x40000000;
                this.target = target;
            }
        }
        this.cause = cause >>> 0;
        // Push KU/IE current and previous down the three-level mode stack.
        this.status = ((this.status & ~63) | ((this.status << 2) & 63)) >>> 0;
        return this.status & bev ? 0xbfc00180 : 0x80000080;
    }

    rfe() {
        this.status = ((this.status & ~15) | ((this.status >>> 2) & 15)) >>> 0;
    }
}
