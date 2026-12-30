import type { BookingRecord, ResolvedConfig } from "../types/index.js";
import type { StaffDiary } from "../clients/staffDiaries.js";
import {
  createCalendarAdapter,
  type BookSlotInput,
  type CalendarAdapter,
  type CalendarAdapterOptions,
  type SlotCandidate,
} from "./calendar.js";

export class StaffDiaryCalendarAdapter implements CalendarAdapter {
  public readonly provider: "google" | "outlook" | "mock";
  private readonly diaries: Array<{ staff: StaffDiary; adapter: CalendarAdapter }>;

  constructor(config: ResolvedConfig, staff: StaffDiary[], opts: CalendarAdapterOptions = {}) {
    this.provider = config.calendar.provider;
    this.diaries = staff.map((member) => {
      const diaryConfig: ResolvedConfig = {
        ...config,
        calendar: {
          ...config.calendar,
          calendarId: member.calendarId || config.calendar.calendarId,
        },
      };
      return { staff: member, adapter: createCalendarAdapter(diaryConfig, opts) };
    });
  }

  private diaryFor(staffName?: string) {
    if (staffName) {
      const match = this.diaries.find((row) => row.staff.name.toLowerCase() === staffName.toLowerCase());
      if (match) return match;
    }
    return this.diaries[0];
  }

  async listAvailableSlots(dateYmd: string, durationMinutes: number, staffName?: string): Promise<SlotCandidate[]> {
    if (staffName) {
      const diary = this.diaryFor(staffName);
      const slots = await diary.adapter.listAvailableSlots(dateYmd, durationMinutes);
      return slots.map((slot) => ({ ...slot, label: `${slot.label} with ${diary.staff.name}` }));
    }

    const merged: SlotCandidate[] = [];
    const seen = new Set<string>();
    for (const diary of this.diaries) {
      const slots = await diary.adapter.listAvailableSlots(dateYmd, durationMinutes);
      for (const slot of slots) {
        const key = slot.startIso;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push({ ...slot, label: `${slot.label} with ${diary.staff.name}` });
      }
    }
    return merged.sort((a, b) => a.startIso.localeCompare(b.startIso));
  }

  async bookSlot(input: BookSlotInput) {
    const preferred = input.staffName ? this.diaryFor(input.staffName) : undefined;
    const candidates = preferred ? [preferred] : this.diaries;
    let lastError = "No staff diary available.";
    for (const diary of candidates) {
      const result = await diary.adapter.bookSlot(input);
      if (result.ok) {
        result.booking.staffName = diary.staff.name;
        return result;
      }
      lastError = result.error;
    }
    return { ok: false as const, error: lastError };
  }

  async rescheduleBooking(bookingId: string, newStartIso: string, durationMinutes: number) {
    for (const diary of this.diaries) {
      const moved = await diary.adapter.rescheduleBooking(bookingId, newStartIso, durationMinutes);
      if (moved.ok) {
        moved.booking.staffName = diary.staff.name;
        return moved;
      }
    }
    return { ok: false as const, error: "Booking not found." };
  }

  async cancelBooking(bookingId: string) {
    for (const diary of this.diaries) {
      const result = await diary.adapter.cancelBooking(bookingId);
      if (result.ok) return result;
    }
    return { ok: false, error: "Booking not found." };
  }

  async getBookingsForCaller(callerPhone: string): Promise<BookingRecord[]> {
    const all: BookingRecord[] = [];
    for (const diary of this.diaries) {
      const rows = await diary.adapter.getBookingsForCaller(callerPhone);
      all.push(...rows.map((row) => ({ ...row, staffName: row.staffName ?? diary.staff.name })));
    }
    return all;
  }
}
