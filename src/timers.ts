import type { Cop0 } from "./cop0.js";

export class Interrupts {
    status = 0;
    mask = 0;

    constructor(private readonly cop0: Cop0) {}

    // Only the source edge latches. IP2 follows the enabled pending sources
    // continuously, including when software unmasks a previously masked IRQ.
    request(source: number) {
        this.status |= 1 << source;
        this.update();
    }

    write(address: number, data: number, lanes: number) {
        if (address === 0x1f801070) this.status &= data | ~lanes;
        else this.mask = ((this.mask & ~lanes) | data) & 0x7ff;
        this.update();
    }

    private update() {
        this.cop0.cause = ((this.cop0.cause & ~0x400) | (this.status & this.mask ? 0x400 : 0)) >>> 0;
    }
}

class Counter {
    count = 0;
    mode = 0x400;
    target = 0;
    private hold = false;
    private fired = false;
    private released = false;
    private blank = false;

    constructor(private readonly index: number, private readonly irq: Interrupts) {}

    read(offset: number, lanes: number) {
        if (!offset) return this.count;
        if (offset === 8) return this.target;
        const result = this.mode;
        this.mode &= ~(lanes & 0x1800); // reached-target and overflow clear on read
        return result;
    }

    write(offset: number, data: number, lanes: number) {
        lanes &= 0xffff;
        if (!lanes) return;
        const value = data & lanes;
        if (offset === 8) {
            this.target = (this.target & ~lanes) | value;
            return;
        }
        if (offset === 4) {
            this.mode = (((this.mode & ~lanes) | value) & 0x3ff) | 0x400;
            this.fired = this.released = false;
            this.count = 0;
        } else this.count = (this.count & ~lanes) | value;
        this.hold = true;
    }

    gate(active: boolean) {
        if (active && !this.blank && (this.mode & 1)) {
            const sync = (this.mode >>> 1) & 3;
            if (sync === 1 || sync === 2) this.count = 0;
            if (sync === 3) this.released = true;
        }
        this.blank = active;
    }

    private get paused() {
        if (!(this.mode & 1)) return false;
        const sync = (this.mode >>> 1) & 3;
        if (this.index === 2) return sync === 0 || sync === 3;
        return sync === 0 && this.blank || sync === 2 && !this.blank || sync === 3 && !this.released;
    }

    // No hidden edge is allowed inside a batch. Stop at the next compare,
    // overflow, reset, wrap or held clock and handle it with the ordinary path.
    distance() {
        if (this.paused) return Infinity;
        if (this.hold || this.count === 0xffff || ((this.mode & 8) && this.count === this.target)) return 1;
        return (this.target > this.count ? this.target : 0xffff) - this.count;
    }

    clock(clocks = 1) {
        if (!clocks || this.paused) return;
        if (this.hold) {
            this.hold = false;
            return;
        }
        this.count += clocks - 1;
        // The target remains readable for a clock. A target reset has an
        // extra zero clock, unlike natural wrap from FFFF.
        if ((this.mode & 8) && this.count === this.target) {
            this.count = 0;
            this.hold = true;
            if (this.target !== 0) return;
        } else this.count = (this.count + 1) & 0xffff;

        const match = this.count === this.target, overflow = this.count === 0xffff;
        if (match) this.mode |= 0x800;
        if (overflow) this.mode |= 0x1000;
        if (!(match && (this.mode & 16) || overflow && (this.mode & 32))) return;
        if (this.fired && !(this.mode & 64)) return;
        this.fired = true;
        if (this.mode & 128) this.mode ^= 0x400;
        else this.mode &= ~0x400;
        if (!(this.mode & 0x400)) this.irq.request(4 + this.index);
    }
}

export class Timers {
    readonly counters: Counter[];
    private hblank = false;
    private vblank = false;
    private now = 0;
    next = 0xffff;

    constructor(private readonly irq: Interrupts) {
        this.counters = [0, 1, 2].map(index => new Counter(index, irq));
    }

    private schedule() {
        let delay = Infinity;
        for (let i = 0; i < 3; i++) {
            const timer = this.counters[i];
            if (!(timer.mode & 0x480)) delay = 1; // end the IRQ pulse
            if (i !== 2 && (timer.mode & 0x100)) continue;
            const distance = timer.distance();
            const divided = i === 2 && (timer.mode & 0x200);
            delay = Math.min(delay, divided ? distance * 8 - (this.now & 7) : distance);
        }
        this.next = this.now + delay;
    }

    sync(tick: number) {
        if (tick === this.now) return;
        const elapsed = tick - this.now;
        for (let i = 0; i < 3; i++) {
            const timer = this.counters[i];
            if (!(timer.mode & 128)) timer.mode |= 0x400;
            if (i !== 2 && (timer.mode & 0x100)) continue;
            const divided = i === 2 && (timer.mode & 0x200);
            timer.clock(divided ? Math.floor(((this.now & 7) + elapsed) / 8) : elapsed);
        }
        this.now = tick;
        if (tick === this.next) this.schedule();
    }

    write(index: number, offset: number, data: number, mask: number) {
        this.counters[index].write(offset, data, mask);
        this.schedule();
    }

    // The scanout unit supplies these edges independently of the CPU clock.
    dotClock() {
        if (this.counters[0].mode & 0x100) {
            this.counters[0].clock();
            if (!(this.counters[0].mode & 0x480)) this.next = this.now + 1;
        }
    }

    setBlank(horizontal: boolean, vertical: boolean, initial = false) {
        this.counters[0].gate(horizontal);
        this.counters[1].gate(vertical);
        if (!initial && horizontal && !this.hblank && (this.counters[1].mode & 0x100)) this.counters[1].clock();
        if (!initial && vertical && !this.vblank) this.irq.request(0);
        this.hblank = horizontal;
        this.vblank = vertical;
        this.schedule();
    }
}
