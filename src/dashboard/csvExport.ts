import type { CallRecord } from "../types/index.js";

function csvCell(value: unknown): string {
  const text = String(value ?? "");
  if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function callLogToCsv(calls: CallRecord[]): string {
  const header = [
    "callSid",
    "startedAt",
    "companyName",
    "callerName",
    "callerPhone",
    "category",
    "serviceRequested",
    "postcode",
    "booked",
    "bookingId",
    "summary",
    "transcript",
  ];
  const rows = calls.map((call) =>
    [
      call.callSid,
      call.startedAt,
      call.companyName ?? "",
      call.callerName ?? "",
      call.callerPhone,
      call.category,
      call.serviceRequested ?? "",
      call.postcode ?? "",
      call.booked ? "yes" : "no",
      call.bookingId ?? "",
      call.callSummary ?? call.ownerSummarySms ?? "",
      call.transcript.map((turn) => `${turn.speaker}: ${turn.text}`).join(" | "),
    ]
      .map(csvCell)
      .join(",")
  );
  return [header.join(","), ...rows].join("\n");
}

export function callMatchesSearch(call: CallRecord, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    call.callSid,
    call.callerName,
    call.callerPhone,
    call.companyName,
    call.category,
    call.serviceRequested,
    call.postcode,
    call.callSummary,
    call.ownerSummarySms,
    ...call.transcript.map((turn) => turn.text),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(q);
}
