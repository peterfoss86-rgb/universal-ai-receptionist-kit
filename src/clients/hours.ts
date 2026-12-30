import type { BusinessHoursWindow } from "../types/index.js";

export interface DayHoursWindow {
  day: number;
  start: string;
  end: string;
  closed?: boolean;
}

const DAY_INDEX: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

function asTrimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
}

export function parseClock(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase().replace(/\./g, "");
  const ampm = cleaned.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/);
  if (ampm) {
    let hour = Number(ampm[1]);
    const minute = Number(ampm[2] ?? "0");
    if (ampm[3] === "pm" && hour < 12) hour += 12;
    if (ampm[3] === "am" && hour === 12) hour = 0;
    if (hour > 23 || minute > 59) return null;
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  }
  const twentyFour = cleaned.match(/^(\d{1,2})(?::(\d{2}))?$/);
  if (!twentyFour) return null;
  const hour = Number(twentyFour[1]);
  const minute = Number(twentyFour[2] ?? "0");
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function expandDayRange(start: number, end: number): number[] {
  const days: number[] = [];
  let cursor = start;
  for (let i = 0; i < 7; i++) {
    days.push(cursor);
    if (cursor === end) break;
    cursor = (cursor + 1) % 7;
  }
  return days;
}

export function summariseHours(windows: DayHoursWindow[]): BusinessHoursWindow {
  const open = windows.filter((row) => !row.closed);
  const days = open.map((row) => row.day).sort((a, b) => a - b);
  const start = open.map((row) => row.start).sort()[0] ?? "09:00";
  const end = open.map((row) => row.end).sort().at(-1) ?? "17:30";
  return { days: days.length ? days : [1, 2, 3, 4, 5], start, end, windows };
}

export function hoursForDay(
  hours: BusinessHoursWindow,
  day: number
): { start: string; end: string } | null {
  if (hours.windows?.length) {
    const row = hours.windows.find((item) => item.day === day);
    if (!row || row.closed) return null;
    return { start: row.start, end: row.end };
  }
  if (!hours.days.includes(day)) return null;
  return { start: hours.start, end: hours.end };
}

export function formatBusinessHours(hours: BusinessHoursWindow): string {
  if (hours.windows?.length) {
    const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    return hours.windows
      .filter((row) => !row.closed)
      .map((row) => `${names[row.day] ?? row.day} ${row.start}-${row.end}`)
      .join(", ");
  }
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const days = hours.days.map((day) => names[day] ?? String(day)).join(", ");
  return `${days} ${hours.start}-${hours.end}`;
}

function parseWindows(raw: unknown): DayHoursWindow[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const windows: DayHoursWindow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") return null;
    const row = item as { day?: unknown; start?: unknown; end?: unknown; closed?: unknown };
    const day = Number(row.day);
    if (!Number.isInteger(day) || day < 0 || day > 6) return null;
    if (row.closed === true || row.closed === "true") {
      windows.push({ day, start: "00:00", end: "00:00", closed: true });
      continue;
    }
    const start = parseClock(asTrimmed(row.start));
    const end = parseClock(asTrimmed(row.end));
    if (!start || !end) return null;
    windows.push({ day, start, end });
  }
  return windows;
}

function parseHoursText(text: string): BusinessHoursWindow | null {
  const clauses = text
    .split(/[,;]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (clauses.length === 0) return null;

  const windows: DayHoursWindow[] = [];
  for (const clause of clauses) {
    const timeMatch = clause.match(
      /(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:-|–|to)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i
    );
    if (!timeMatch) return null;
    const start = parseClock(timeMatch[1]);
    const end = parseClock(timeMatch[2]);
    if (!start || !end) return null;
    const lower = clause.toLowerCase();
    let days: number[] | null = null;
    if (/\b(every\s*day|daily|7\s*days|mon(?:day)?\s*(?:-|–|to)\s*sun(?:day)?)\b/.test(lower)) {
      days = [0, 1, 2, 3, 4, 5, 6];
    } else {
      const range = lower.match(
        /\b(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?)\s*(?:-|–|to)\s*(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b/
      );
      if (range) {
        const startDay = DAY_INDEX[range[1]];
        const endDay = DAY_INDEX[range[2]];
        if (startDay === undefined || endDay === undefined) return null;
        days = expandDayRange(startDay, endDay);
      } else {
        const single = lower.match(
          /\b(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b/
        );
        if (single && DAY_INDEX[single[1]] !== undefined) days = [DAY_INDEX[single[1]]];
      }
    }
    if (!days) return null;
    for (const day of days) windows.push({ day, start, end });
  }
  return windows.length ? summariseHours(windows) : null;
}

export function tryParseOpeningHours(raw: unknown): { ok: true; hours: BusinessHoursWindow } | { ok: false } {
  if (raw === undefined || raw === null || raw === "") return { ok: false };
  if (typeof raw === "string") {
    const hours = parseHoursText(raw);
    return hours ? { ok: true, hours } : { ok: false };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as { days?: unknown; start?: unknown; end?: unknown; windows?: unknown };
    if (obj.windows !== undefined) {
      const windows = parseWindows(obj.windows);
      return windows ? { ok: true, hours: summariseHours(windows) } : { ok: false };
    }
    const days = Array.isArray(obj.days)
      ? obj.days.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
      : [];
    const start = parseClock(asTrimmed(obj.start));
    const end = parseClock(asTrimmed(obj.end));
    if (!days.length || !start || !end) return { ok: false };
    return { ok: true, hours: { days, start, end } };
  }
  if (Array.isArray(raw)) {
    const windows = parseWindows(raw);
    return windows ? { ok: true, hours: summariseHours(windows) } : { ok: false };
  }
  return { ok: false };
}
