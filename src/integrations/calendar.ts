import crypto from "node:crypto";
import type { BookingRecord, ResolvedConfig } from "../types/index.js";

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
}

export interface CalendarAdapter {
  readonly provider: "google" | "outlook" | "mock";
  listAvailableSlots(dateYmd: string, durationMinutes: number): Promise<SlotCandidate[]>;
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
    if (!this.config.businessHours.days.includes(weekday)) {
      return [];
    }

    const [startH, startM] = this.config.businessHours.start.split(":").map(Number);
    const [endH, endM] = this.config.businessHours.end.split(":").map(Number);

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
}

/**
 * Google Calendar REST v3 adapter. Uses live OAuth Bearer token when configured
 * and dryRun is false; otherwise delegates to local MockCalendarAdapter.
 */
export class GoogleCalendarAdapter extends MockCalendarAdapter {
  private readonly accessToken?: string;
  private readonly dryRun: boolean;
  private readonly calendarId: string;

  constructor(config: ResolvedConfig, opts: { accessToken?: string; dryRun?: boolean } = {}) {
    super(config, "google");
    this.accessToken = opts.accessToken ?? process.env.GOOGLE_CALENDAR_ACCESS_TOKEN;
    this.dryRun = opts.dryRun ?? !this.accessToken;
    this.calendarId = config.calendar.calendarId;
  }

  override async bookSlot(input: BookSlotInput) {
    const localResult = await super.bookSlot(input);
    if (!localResult.ok || this.dryRun || !this.accessToken) {
      return localResult;
    }

    const url = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(this.calendarId)}/events`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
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
      return { ok: false as const, error: `Google Calendar API error: ${res.status}` };
    }
    return localResult;
  }
}

/**
 * Microsoft Outlook / 365 Graph API adapter.
 */
export class OutlookCalendarAdapter extends MockCalendarAdapter {
  private readonly accessToken?: string;
  private readonly dryRun: boolean;

  constructor(config: ResolvedConfig, opts: { accessToken?: string; dryRun?: boolean } = {}) {
    super(config, "outlook");
    this.accessToken = opts.accessToken ?? process.env.OUTLOOK_GRAPH_ACCESS_TOKEN;
    this.dryRun = opts.dryRun ?? !this.accessToken;
  }

  override async bookSlot(input: BookSlotInput) {
    const localResult = await super.bookSlot(input);
    if (!localResult.ok || this.dryRun || !this.accessToken) {
      return localResult;
    }

    const res = await fetch("https://graph.microsoft.com/v1.0/me/events", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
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
      return { ok: false as const, error: `Outlook Graph API error: ${res.status}` };
    }
    return localResult;
  }
}

export function createCalendarAdapter(
  config: ResolvedConfig,
  opts: { dryRun?: boolean } = {}
): CalendarAdapter {
  if (config.calendar.provider === "google") {
    return new GoogleCalendarAdapter(config, opts);
  }
  if (config.calendar.provider === "outlook") {
    return new OutlookCalendarAdapter(config, opts);
  }
  return new MockCalendarAdapter(config, "mock");
}
