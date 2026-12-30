import type { ReceptionistStore } from "./store.js";
import type { ClientRuntime } from "../clients/runtime.js";
import { clientExtras } from "../clients/extras.js";

export interface ReminderRunResult {
  sentCount: number;
}

export async function runDueReminders(params: {
  store: ReceptionistStore;
  nowMs: number;
  runtimeForCall: (callSid: string) => ClientRuntime;
}): Promise<ReminderRunResult> {
  let sentCount = 0;
  for (const call of params.store.listCalls()) {
    if (!call.booked || call.reminderSent || !call.bookingStartIso) continue;
    const runtime = params.runtimeForCall(call.callSid);
    const hours = clientExtras(runtime.config).reminderHoursBefore ?? 24;
    const start = Date.parse(call.bookingStartIso);
    if (Number.isNaN(start) || start - params.nowMs > hours * 3600_000 || start < params.nowMs) continue;
    const sent = await runtime.sms.sendSms({
      to: call.callerPhone,
      body: `${runtime.config.companyName}: Reminder — your ${call.serviceRequested ?? "appointment"} is booked for ${call.bookingStartIso.slice(0, 16).replace("T", " ")}. Reply CANCEL to cancel or RESCHEDULE with a new day and time.`,
      purpose: "appointment_reminder",
    });
    call.reminderSent = true;
    call.smsSentIds = [...(call.smsSentIds ?? []), sent.id];
    params.store.upsertCall(call);
    sentCount += 1;
  }
  return { sentCount };
}

let reminderTimer: ReturnType<typeof setInterval> | undefined;

export function startReminderScheduler(params: {
  run: () => Promise<unknown>;
  intervalMs?: number;
}): boolean {
  if (reminderTimer) return false;
  const intervalMs = params.intervalMs ?? 15 * 60_000;
  reminderTimer = setInterval(() => {
    void params.run().catch((err) => {
      console.warn(`[reminders] scheduled run failed: ${err instanceof Error ? err.message : "unknown"}`);
    });
  }, intervalMs);
  reminderTimer.unref?.();
  return true;
}

export function stopReminderScheduler(): void {
  if (!reminderTimer) return;
  clearInterval(reminderTimer);
  reminderTimer = undefined;
}

export function reminderSchedulerStarted(): boolean {
  return Boolean(reminderTimer);
}
