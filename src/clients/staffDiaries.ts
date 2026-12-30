import type { ClientExtras } from "../types/index.js";

export interface StaffDiary {
  name: string;
  calendarId?: string;
  transferNumber?: string;
}

export function parseStaffDiaries(raw: unknown, existing?: StaffDiary[]): StaffDiary[] {
  if (raw === undefined || raw === null) return existing ?? [];
  if (Array.isArray(raw)) {
    const parsed: StaffDiary[] = [];
    for (const row of raw) {
      if (!row || typeof row !== "object") continue;
      const item = row as { name?: unknown; calendarId?: unknown; transferNumber?: unknown };
      const name = String(item.name ?? "").trim();
      if (!name) continue;
      parsed.push({
        name,
        calendarId: item.calendarId ? String(item.calendarId).trim() : undefined,
        transferNumber: item.transferNumber ? String(item.transferNumber).trim() : undefined,
      });
    }
    return parsed;
  }

  return String(raw)
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [name, calendarId, transferNumber] = line.split("|").map((part) => part.trim());
      return {
        name,
        calendarId: calendarId || undefined,
        transferNumber: transferNumber || undefined,
      };
    })
    .filter((row) => row.name);
}

export function matchStaffDiary(text: string, diaries: StaffDiary[] | undefined): StaffDiary | undefined {
  if (!diaries?.length) return undefined;
  const lower = text.toLowerCase();
  return diaries.find((diary) => diary.name && lower.includes(diary.name.toLowerCase()));
}

export function staffDiariesFromExtras(extras: ClientExtras | undefined): StaffDiary[] {
  return extras?.staffDiaries ?? [];
}
