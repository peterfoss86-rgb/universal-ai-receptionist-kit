import crypto from "node:crypto";
import type { BookingRecord, ResolvedConfig } from "../types/index.js";
import { hoursForDay } from "../clients/hours.js";

export interface SlotCandidate {
  startIso: string;
  endIso: string;
  label: string;
}

export interface BookSlotInput {
  callerName: string;
  callerPhone: string;
  serviceName: string;
  postcode?: string;
  address?: string;
  startIso: string;
  durationMinutes: number;
  notes?: string;
  staffName?: string;
}

export interface CalendarAdapter {
  readonly provider: "google" | "outlook" | "mock";
  listAvailableSlots(dateYmd: string, durationMinutes: number, staffName?: string): Promise<SlotCandidate[]>;
  bookSlot(input: BookSlotInput): Promise<{ ok: true; booking: BookingRecord } | { ok: false; error: string }>;
  rescheduleBooking(
    bookingId: string,
    newStartIso: string,
    durationMinutes: number
  ): Promise<{ ok: true; booking: BookingRecord } | { ok: false; error: string }>;
  cancelBooking(bookingId: string): Promise<{ ok: boolean; error?: string }>;
  getBookingsForCaller(callerPhone: string): Promise<BookingRecord[]>;
}

function overlapsWithBuffer(
  startA: number,
  endA: number,
  startB: number,
  endB: number,
  bufferMs: number
): boolean {
  return startA < endB + bufferMs && endA + bufferMs > startB;
}

/**
 * Full-featured in-memory calendar adapter with conflict checks, travel buffers,
 * max jobs per day, rescheduling, and cancellation. Used in dry-run/tests and as
 * a fallback base for Google/Outlook adapters.
 */
export class MockCalendarAdapter implements CalendarAdapter {
  public readonly provider: "google" | "outlook" | "mock";
  private bookings = new Map<string, BookingRecord>();
  private readonly config: ResolvedConfig;

  constructor(config: ResolvedConfig, provider: "google" | "outlook" | "mock" = "mock") {
    this.config = config;
    this.provider = provider;
  }

  private getBufferMs(): number {
    return this.config.calendar.travelBufferMinutes * 60_000;
  }

  async listAvailableSlots(dateYmd: string, durationMinutes: number): Promise<SlotCandidate[]> {
    const [year, month, day] = dateYmd.split("-").map(Number);
    if (!year || !month || !day) return [];
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    const window = hoursForDay(this.config.businessHours, weekday);
    if (!window) {
      return [];
    }

    const [startH, startM] = window.start.split(":").map(Number);
    const [endH, endM] = window.end.split(":").map(Number);

    const activeDayBookings = Array.from(this.bookings.values()).filter(
      (b) => b.status !== "cancelled" && b.startIso.startsWith(dateYmd)
    );
    if (activeDayBookings.length >= this.config.calendar.maxJobsPerDay) {
      return [];
    }

    const candidates: SlotCandidate[] = [];
    const stepMinutes = 60;
    const bufferMs = this.getBufferMs();

    for (
      let mins = startH * 60 + startM;
      mins + durationMinutes <= endH * 60 + endM;
      mins += stepMinutes
    ) {
      const hh = String(Math.floor(mins / 60)).padStart(2, "0");
      const mm = String(mins % 60).padStart(2, "0");
      const startIso = `${dateYmd}T${hh}:${mm}:00.000Z`;
      const startMs = Date.parse(startIso);
      const endMs = startMs + durationMinutes * 60_000;
      const endIso = new Date(endMs).toISOString();

      const conflict = activeDayBookings.some((b) =>
        overlapsWithBuffer(startMs, endMs, Date.parse(b.startIso), Date.parse(b.endIso), bufferMs)
      );

      if (!conflict) {
        const endHh = String(Math.floor((mins + durationMinutes) / 60)).padStart(2, "0");
        const endMm = String((mins + durationMinutes) % 60).padStart(2, "0");
        candidates.push({
          startIso,
          endIso,
          label: `${dateYmd} ${hh}:${mm}–${endHh}:${endMm}`,
        });
      }
    }

    return candidates;
  }

  async bookSlot(
    input: BookSlotInput
  ): Promise<{ ok: true; booking: BookingRecord } | { ok: false; error: string }> {
    const startMs = Date.parse(input.startIso);
    if (Number.isNaN(startMs)) {
      return { ok: false, error: "Invalid start time format." };
    }
    const endMs = startMs + input.durationMinutes * 60_000;
    const dateYmd = input.startIso.slice(0, 10);
    const bufferMs = this.getBufferMs();

    const activeDayBookings = Array.from(this.bookings.values()).filter(
      (b) => b.status !== "cancelled" && b.startIso.startsWith(dateYmd)
    );

    if (activeDayBookings.length >= this.config.calendar.maxJobsPerDay) {
      return { ok: false, error: "Daily maximum job capacity reached." };
    }

    const conflict = activeDayBookings.find((b) =>
      overlapsWithBuffer(startMs, endMs, Date.parse(b.startIso), Date.parse(b.endIso), bufferMs)
    );

    if (conflict) {
      return {
        ok: false,
        error: `Slot conflicts with an existing booking (${conflict.startIso}) including ${this.config.calendar.travelBufferMinutes}-minute travel buffer.`,
      };
    }

    const booking: BookingRecord = {
      bookingId: `bk_${crypto.randomUUID().slice(0, 8)}`,
      provider: this.provider,
      callerName: input.callerName,
      callerPhone: input.callerPhone,
      serviceName: input.serviceName,
      postcode: input.postcode,
      address: input.address,
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
      notes: input.notes,
      status: "confirmed",
    };

    this.bookings.set(booking.bookingId, booking);
    return { ok: true, booking };
  }

  async rescheduleBooking(
    bookingId: string,
    newStartIso: string,
    durationMinutes: number
  ): Promise<{ ok: true; booking: BookingRecord } | { ok: false; error: string }> {
    const existing = this.bookings.get(bookingId);
    if (!existing || existing.status === "cancelled") {
      return { ok: false, error: "Booking not found." };
    }

    const startMs = Date.parse(newStartIso);
    if (Number.isNaN(startMs)) {
      return { ok: false, error: "Invalid new start time." };
    }
    const endMs = startMs + durationMinutes * 60_000;
    const bufferMs = this.getBufferMs();

    const conflict = Array.from(this.bookings.values()).find(
      (b) =>
        b.bookingId !== bookingId &&
        b.status !== "cancelled" &&
        overlapsWithBuffer(startMs, endMs, Date.parse(b.startIso), Date.parse(b.endIso), bufferMs)
    );

    if (conflict) {
      return { ok: false, error: "New slot conflicts with another booking." };
    }

    const updated: BookingRecord = {
      ...existing,
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
      status: "rescheduled",
    };
    this.bookings.set(bookingId, updated);
    return { ok: true, booking: updated };
  }

  async cancelBooking(bookingId: string): Promise<{ ok: boolean; error?: string }> {
    const existing = this.bookings.get(bookingId);
    if (!existing) {
      return { ok: false, error: "Booking not found." };
    }
    this.bookings.set(bookingId, { ...existing, status: "cancelled" });
    return { ok: true };
  }

  async getBookingsForCaller(callerPhone: string): Promise<BookingRecord[]> {
    return Array.from(this.bookings.values()).filter(
      (b) => b.callerPhone === callerPhone && b.status !== "cancelled"
    );
  }

  getBooking(bookingId: string): BookingRecord | undefined {
    return this.bookings.get(bookingId);
  }
}

export interface BusyInterval {
  startIso: string;
  endIso: string;
}

export interface CalendarAdapterOptions {
  accessToken?: string;
  dryRun?: boolean;
  clientId?: string;
  fetchImpl?: typeof fetch;
  getAccessToken?: () => Promise<string | undefined>;
  onDryRun?: (summary: string, payload?: Record<string, unknown>) => void;
}

function slotConflictsBusy(startIso: string, endIso: string, busy: BusyInterval[], bufferMs: number): boolean {
  const startMs = Date.parse(startIso);
  const endMs = Date.parse(endIso);
  return busy.some((block) =>
    overlapsWithBuffer(startMs, endMs, Date.parse(block.startIso), Date.parse(block.endIso), bufferMs)
  );
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Google Calendar REST v3 adapter. Uses a live OAuth token when configured
 * and dryRun is false; otherwise delegates to local MockCalendarAdapter.
 * Remote failures fall back to the built-in diary so calls keep working.
 */
export class GoogleCalendarAdapter extends MockCalendarAdapter {
  private readonly accessToken?: string;
  private readonly dryRun: boolean;
  private readonly calendarId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly getAccessToken?: () => Promise<string | undefined>;
  private readonly onDryRun?: (summary: string, payload?: Record<string, unknown>) => void;
  private readonly travelBufferMinutes: number;

  constructor(config: ResolvedConfig, opts: CalendarAdapterOptions = {}) {
    super(config, "google");
    this.accessToken = opts.accessToken ?? process.env.GOOGLE_CALENDAR_ACCESS_TOKEN;
    this.getAccessToken = opts.getAccessToken;
    this.dryRun = opts.dryRun ?? !(this.accessToken || this.getAccessToken);
    this.calendarId = config.calendar.calendarId || "primary";
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.onDryRun = opts.onDryRun;
    this.travelBufferMinutes = config.calendar.travelBufferMinutes;
  }

  private async token(): Promise<string | undefined> {
    if (this.getAccessToken) {
      try {
        return (await this.getAccessToken()) ?? this.accessToken;
      } catch {
        return this.accessToken;
      }
    }
    return this.accessToken;
  }

  private async liveReady(): Promise<string | undefined> {
    if (this.dryRun) return undefined;
    return this.token();
  }

  override async listAvailableSlots(dateYmd: string, durationMinutes: number): Promise<SlotCandidate[]> {
    const local = await super.listAvailableSlots(dateYmd, durationMinutes);
    const access = await this.liveReady();
    if (!access) {
      if (this.dryRun) {
        this.onDryRun?.(`Would read Google free/busy for ${dateYmd}`, { dateYmd, calendarId: this.calendarId });
      }
      return local;
    }
    try {
      const busy = await this.fetchBusy(access, dateYmd);
      const bufferMs = this.travelBufferMinutes * 60_000;
      return local.filter((slot) => !slotConflictsBusy(slot.startIso, slot.endIso, busy, bufferMs));
    } catch (err) {
      console.warn(`[calendar] Google free/busy failed; using built-in diary: ${err instanceof Error ? err.message : "unknown"}`);
      return local;
    }
  }

  private async fetchBusy(access: string, dateYmd: string): Promise<BusyInterval[]> {
    const res = await this.fetchImpl("https://www.googleapis.com/calendar/v3/freeBusy", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        timeMin: `${dateYmd}T00:00:00.000Z`,
        timeMax: `${dateYmd}T23:59:59.000Z`,
        items: [{ id: this.calendarId }],
      }),
    });
    if (!res.ok) throw new Error(`Google freeBusy HTTP ${res.status}`);
    const json = await readJson(res);
    const calendars = (json.calendars ?? {}) as Record<string, { busy?: Array<{ start: string; end: string }> }>;
    const busy = calendars[this.calendarId]?.busy ?? [];
    return busy.map((b) => ({ startIso: b.start, endIso: b.end }));
  }

  override async bookSlot(input: BookSlotInput) {
    const localResult = await super.bookSlot(input);
    if (!localResult.ok) return localResult;
    const access = await this.liveReady();
    if (!access) {
      this.onDryRun?.("Would create Google Calendar event", {
        summary: `${input.serviceName} — ${input.callerName}`,
        startIso: localResult.booking.startIso,
      });
      return localResult;
    }

    try {
      const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(this.calendarId)}/events`;
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${access}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          summary: `${input.serviceName} — ${input.callerName}`,
          location: [input.address, input.postcode].filter(Boolean).join(", "),
          description: `Phone: ${input.callerPhone}\nNotes: ${input.notes ?? ""}`,
          start: { dateTime: localResult.booking.startIso },
          end: { dateTime: localResult.booking.endIso },
        }),
      });
      if (!res.ok) {
        console.warn(`[calendar] Google event create HTTP ${res.status}; keeping built-in diary booking`);
        return localResult;
      }
      const json = await readJson(res);
      if (typeof json.id === "string") {
        localResult.booking.externalEventId = json.id;
      }
      return localResult;
    } catch (err) {
      console.warn(`[calendar] Google event create failed; keeping built-in diary booking: ${err instanceof Error ? err.message : "unknown"}`);
      return localResult;
    }
  }

  override async rescheduleBooking(bookingId: string, newStartIso: string, durationMinutes: number) {
    const before = await super.rescheduleBooking(bookingId, newStartIso, durationMinutes);
    if (!before.ok) return before;
    const access = await this.liveReady();
    const eventId = before.booking.externalEventId;
    if (!access || !eventId) {
      this.onDryRun?.("Would update Google Calendar event", { bookingId, newStartIso });
      return before;
    }
    try {
      const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(this.calendarId)}/events/${encodeURIComponent(eventId)}`;
      const res = await this.fetchImpl(url, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${access}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          start: { dateTime: before.booking.startIso },
          end: { dateTime: before.booking.endIso },
        }),
      });
      if (!res.ok) {
        console.warn(`[calendar] Google event update HTTP ${res.status}; local reschedule kept`);
      }
    } catch (err) {
      console.warn(`[calendar] Google event update failed: ${err instanceof Error ? err.message : "unknown"}`);
    }
    return before;
  }

  override async cancelBooking(bookingId: string): Promise<{ ok: boolean; error?: string }> {
    const match = this.getBooking(bookingId);
    const local = await super.cancelBooking(bookingId);
    const access = await this.liveReady();
    if (!access || !match?.externalEventId) {
      this.onDryRun?.("Would cancel Google Calendar event", { bookingId });
      return local;
    }
    try {
      const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(this.calendarId)}/events/${encodeURIComponent(match.externalEventId)}`;
      await this.fetchImpl(url, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${access}` },
      });
    } catch (err) {
      console.warn(`[calendar] Google event cancel failed: ${err instanceof Error ? err.message : "unknown"}`);
    }
    return local;
  }
}

/**
 * Microsoft Outlook / 365 Graph API adapter.
 */
export class OutlookCalendarAdapter extends MockCalendarAdapter {
  private readonly accessToken?: string;
  private readonly dryRun: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly getAccessToken?: () => Promise<string | undefined>;
  private readonly onDryRun?: (summary: string, payload?: Record<string, unknown>) => void;
  private readonly travelBufferMinutes: number;
  private readonly calendarId: string;

  constructor(config: ResolvedConfig, opts: CalendarAdapterOptions = {}) {
    super(config, "outlook");
    this.accessToken = opts.accessToken ?? process.env.OUTLOOK_GRAPH_ACCESS_TOKEN;
    this.getAccessToken = opts.getAccessToken;
    this.dryRun = opts.dryRun ?? !(this.accessToken || this.getAccessToken);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.onDryRun = opts.onDryRun;
    this.travelBufferMinutes = config.calendar.travelBufferMinutes;
    this.calendarId = config.calendar.calendarId || "primary";
  }

  private async token(): Promise<string | undefined> {
    if (this.getAccessToken) {
      try {
        return (await this.getAccessToken()) ?? this.accessToken;
      } catch {
        return this.accessToken;
      }
    }
    return this.accessToken;
  }

  private async liveReady(): Promise<string | undefined> {
    if (this.dryRun) return undefined;
    return this.token();
  }

  override async listAvailableSlots(dateYmd: string, durationMinutes: number): Promise<SlotCandidate[]> {
    const local = await super.listAvailableSlots(dateYmd, durationMinutes);
    const access = await this.liveReady();
    if (!access) {
      if (this.dryRun) {
        this.onDryRun?.(`Would read Outlook free/busy for ${dateYmd}`, { dateYmd });
      }
      return local;
    }
    try {
      const busy = await this.fetchBusy(access, dateYmd);
      const bufferMs = this.travelBufferMinutes * 60_000;
      return local.filter((slot) => !slotConflictsBusy(slot.startIso, slot.endIso, busy, bufferMs));
    } catch (err) {
      console.warn(`[calendar] Outlook free/busy failed; using built-in diary: ${err instanceof Error ? err.message : "unknown"}`);
      return local;
    }
  }

  private async fetchBusy(access: string, dateYmd: string): Promise<BusyInterval[]> {
    const res = await this.fetchImpl("https://graph.microsoft.com/v1.0/me/calendar/getSchedule", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${access}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        schedules: ["me"],
        startTime: { dateTime: `${dateYmd}T00:00:00`, timeZone: "UTC" },
        endTime: { dateTime: `${dateYmd}T23:59:59`, timeZone: "UTC" },
        availabilityViewInterval: 30,
      }),
    });
    if (!res.ok) throw new Error(`Outlook getSchedule HTTP ${res.status}`);
    const json = await readJson(res);
    const value = Array.isArray(json.value) ? json.value : [];
    const first = (value[0] ?? {}) as { scheduleItems?: Array<{ start?: { dateTime?: string }; end?: { dateTime?: string } }> };
    return (first.scheduleItems ?? [])
      .filter((item) => item.start?.dateTime && item.end?.dateTime)
      .map((item) => ({
        startIso: new Date(item.start!.dateTime as string).toISOString(),
        endIso: new Date(item.end!.dateTime as string).toISOString(),
      }));
  }

  override async bookSlot(input: BookSlotInput) {
    const localResult = await super.bookSlot(input);
    if (!localResult.ok) return localResult;
    const access = await this.liveReady();
    if (!access) {
      this.onDryRun?.("Would create Outlook calendar event", {
        subject: `${input.serviceName} — ${input.callerName}`,
        startIso: localResult.booking.startIso,
      });
      return localResult;
    }

    try {
      const res = await this.fetchImpl("https://graph.microsoft.com/v1.0/me/events", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${access}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          subject: `${input.serviceName} — ${input.callerName}`,
          body: {
            contentType: "Text",
            content: `Phone: ${input.callerPhone}\nNotes: ${input.notes ?? ""}`,
          },
          location: {
            displayName: [input.address, input.postcode].filter(Boolean).join(", "),
          },
          start: { dateTime: localResult.booking.startIso, timeZone: "UTC" },
          end: { dateTime: localResult.booking.endIso, timeZone: "UTC" },
        }),
      });
      if (!res.ok) {
        console.warn(`[calendar] Outlook event create HTTP ${res.status}; keeping built-in diary booking`);
        return localResult;
      }
      const json = await readJson(res);
      if (typeof json.id === "string") localResult.booking.externalEventId = json.id;
      return localResult;
    } catch (err) {
      console.warn(`[calendar] Outlook event create failed; keeping built-in diary booking: ${err instanceof Error ? err.message : "unknown"}`);
      return localResult;
    }
  }

  override async rescheduleBooking(bookingId: string, newStartIso: string, durationMinutes: number) {
    const before = await super.rescheduleBooking(bookingId, newStartIso, durationMinutes);
    if (!before.ok) return before;
    const access = await this.liveReady();
    const eventId = before.booking.externalEventId;
    if (!access || !eventId) {
      this.onDryRun?.("Would update Outlook calendar event", { bookingId, newStartIso });
      return before;
    }
    try {
      const res = await this.fetchImpl(`https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(eventId)}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${access}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          start: { dateTime: before.booking.startIso, timeZone: "UTC" },
          end: { dateTime: before.booking.endIso, timeZone: "UTC" },
        }),
      });
      if (!res.ok) console.warn(`[calendar] Outlook event update HTTP ${res.status}; local reschedule kept`);
    } catch (err) {
      console.warn(`[calendar] Outlook event update failed: ${err instanceof Error ? err.message : "unknown"}`);
    }
    return before;
  }

  override async cancelBooking(bookingId: string): Promise<{ ok: boolean; error?: string }> {
    const match = this.getBooking(bookingId);
    const local = await super.cancelBooking(bookingId);
    const access = await this.liveReady();
    if (!access || !match?.externalEventId) {
      this.onDryRun?.("Would cancel Outlook calendar event", { bookingId });
      return local;
    }
    try {
      await this.fetchImpl(`https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(match.externalEventId)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${access}` },
      });
    } catch (err) {
      console.warn(`[calendar] Outlook event cancel failed: ${err instanceof Error ? err.message : "unknown"}`);
    }
    return local;
  }
}

export function createCalendarAdapter(
  config: ResolvedConfig,
  opts: CalendarAdapterOptions = {}
): CalendarAdapter {
  if (config.calendar.provider === "google") {
    return new GoogleCalendarAdapter(config, opts);
  }
  if (config.calendar.provider === "outlook") {
    return new OutlookCalendarAdapter(config, opts);
  }
  return new MockCalendarAdapter(config, "mock");
}
