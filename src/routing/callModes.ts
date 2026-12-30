import type { CallOperatingMode, ResolvedConfig } from "../types/index.js";
import { hoursForDay } from "../clients/hours.js";

export interface OverrideState {
  active: boolean;
  expiresAtMs: number | null;
  reason?: string;
}

export class CallModeManager {
  private override: OverrideState = { active: false, expiresAtMs: null };

  getOverrideState(nowMs = Date.now()): OverrideState {
    if (this.override.active && this.override.expiresAtMs !== null && nowMs >= this.override.expiresAtMs) {
      this.override = { active: false, expiresAtMs: null };
    }
    return { ...this.override };
  }

  /**
   * Parses and applies "On the Tools" SMS commands:
   * - "ON" / "AI ON" -> direct AI indefinitely until OFF
   * - "AI ON 1H" / "AI ON 2H" / "BUSY 2H" / "BUSY 30M" -> direct AI for duration
   * - "OFF" / "AI OFF" -> back to normal schedule
   * - "STATUS" -> reports current override state
   */
  handleSmsOverrideCommand(
    fromNumber: string,
    body: string,
    config: ResolvedConfig,
    nowMs = Date.now()
  ): { accepted: boolean; reply: string; state: OverrideState } {
    const authorised = new Set([
      config.ownerMobile,
      ...(config.overrideAuthorisedNumbers ?? []),
    ]);

    if (!authorised.has(fromNumber)) {
      return {
        accepted: false,
        reply: "Unauthorised number for mode override.",
        state: this.getOverrideState(nowMs),
      };
    }

    const cmd = body.trim().toUpperCase();

    if (cmd === "OFF" || cmd === "AI OFF") {
      this.override = { active: false, expiresAtMs: null };
      return {
        accepted: true,
        reply: `${config.companyName}: Direct AI override turned OFF. Normal business-hours overflow resumed.`,
        state: this.getOverrideState(nowMs),
      };
    }

    if (cmd === "STATUS") {
      const current = this.getOverrideState(nowMs);
      const reply = current.active
        ? current.expiresAtMs
          ? `Direct AI override is ON until ${new Date(current.expiresAtMs).toLocaleTimeString("en-GB", { timeZone: config.timezone, hour: "2-digit", minute: "2-digit" })} UK.`
          : "Direct AI override is ON until you text OFF."
        : "Direct AI override is OFF (running normal schedule).";
      return { accepted: true, reply, state: current };
    }

    const timedMatch = cmd.match(/^(?:AI\s+ON|BUSY|ON)\s+(\d+)\s*([HM])$/);
    if (timedMatch) {
      const amount = Number(timedMatch[1]);
      const unit = timedMatch[2];
      const durationMs = unit === "H" ? amount * 3600_000 : amount * 60_000;
      const expiresAtMs = nowMs + durationMs;
      this.override = {
        active: true,
        expiresAtMs,
        reason: cmd,
      };
      return {
        accepted: true,
        reply: `${config.companyName}: Direct AI override ON for ${amount}${unit.toLowerCase()}. Calls will go straight to AI without ringing your mobile.`,
        state: this.getOverrideState(nowMs),
      };
    }

    if (cmd === "ON" || cmd === "AI ON" || cmd === "BUSY") {
      this.override = { active: true, expiresAtMs: null, reason: cmd };
      return {
        accepted: true,
        reply: `${config.companyName}: Direct AI override ON until you text OFF.`,
        state: this.getOverrideState(nowMs),
      };
    }

    return {
      accepted: false,
      reply: "Unknown command. Text ON, OFF, AI ON 1H, BUSY 2H, or STATUS.",
      state: this.getOverrideState(nowMs),
    };
  }

  isWithinBusinessHours(config: ResolvedConfig, now = new Date()): boolean {
    const formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: config.timezone,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const parts = formatter.formatToParts(now);
    const weekdayStr = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
    const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "12");
    const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");

    const dayMap: Record<string, number> = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
    };
    const dayNum = dayMap[weekdayStr] ?? 1;

    const window = hoursForDay(config.businessHours, dayNum);
    if (!window) {
      return false;
    }

    const [startH, startM] = window.start.split(":").map(Number);
    const [endH, endM] = window.end.split(":").map(Number);
    const nowMins = hour * 60 + minute;
    const startMins = startH * 60 + startM;
    const endMins = endH * 60 + endM;

    return nowMins >= startMins && nowMins < endMins;
  }

  resolveOperatingMode(
    config: ResolvedConfig,
    opts: { now?: Date; spendCapReached?: boolean } = {}
  ): CallOperatingMode {
    if (opts.spendCapReached) {
      return "failover_only";
    }
    const envOverride = (process.env.CALL_MODE_OVERRIDE ?? "").trim().toLowerCase();
    if (envOverride === "ai_first" || envOverride === "direct_ai_override") {
      return "direct_ai_override";
    }
    if (envOverride === "overflow") {
      return "overflow";
    }
    if (envOverride === "out_of_hours") {
      return "out_of_hours";
    }
    const now = opts.now ?? new Date();
    const override = this.getOverrideState(now.getTime());
    if (override.active) {
      return "direct_ai_override";
    }
    return this.isWithinBusinessHours(config, now) ? "overflow" : "out_of_hours";
  }

  isVipCaller(callerPhone: string, config: ResolvedConfig): boolean {
    return (config.vipNumbers ?? []).includes(callerPhone);
  }
}
