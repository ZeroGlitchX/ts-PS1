// Send short, renewable pulses only while a running guest requests them.
// A lost device or rejected browser call must never stall the emulated pad.
export class Feedback {
    private active?: GamepadHapticActuator;
    private until = 0;
    private value = 0;

    stop() {
        const previous = this.active;
        this.active = undefined;
        this.value = this.until = 0;
        if (!previous) return;
        try {
            if (previous.reset) void previous.reset().catch(() => {});
            else void previous.playEffect("dual-rumble", {
                duration: 0, weakMagnitude: 0, strongMagnitude: 0
            }).catch(() => {});
        } catch { /* The device may already be disconnected. */ }
    }

    update(device: Gamepad | undefined, small: number, large: number, now: number) {
        const actuator = device?.connected ? device.vibrationActuator : undefined;
        if (actuator !== this.active) this.stop();
        if (!actuator?.playEffect || !(small || large)) return this.stop();
        const value = (small << 8) | large;
        if (value === this.value && now < this.until) return;
        this.active = actuator;
        this.value = value;
        this.until = now + 60;
        try {
            void actuator.playEffect("dual-rumble", {
                duration: 100, weakMagnitude: small, strongMagnitude: large / 255
            }).catch(() => {});
        } catch { this.stop(); }
    }
}
