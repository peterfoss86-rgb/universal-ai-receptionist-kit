import type { CallRecord, ResolvedConfig } from "../types/index.js";

function bookedSlotLabel(record: CallRecord): string | undefined {
  const date = record.extractedFields.preferredDate;
  const time =
    record.extractedFields.preferredTime ??
    record.extractedFields.preferredWindow ??
    record.extractedFields.bookedSlot;
  if (date && time) return `${date} ${time}`;
  if (date) return date;
  if (time) return time;
  if (record.bookingId) return `booking ${record.bookingId}`;
  return undefined;
}

/**
 * Plain-English owner SMS / dashboard summary for a completed call.
 */
export function buildOwnerSummarySms(
  record: CallRecord,
  config?: Pick<ResolvedConfig, "companyName">
): string {
  const business = record.companyName ?? config?.companyName ?? "the business";
  const caller = record.callerName?.trim() || "Unknown caller";
  const phone = record.callerPhone || "unknown number";
  const postcode = record.postcode ? `, ${record.postcode}` : "";
  const fault =
    record.serviceRequested ||
    record.extractedFields.issue ||
    record.extractedFields.details ||
    "general enquiry";

  let outcome: string;
  if (record.booked) {
    const slot = bookedSlotLabel(record);
    outcome = slot ? `Booked ${slot}` : "Booking captured";
  } else if (record.category === "spam_blocked" || record.category === "Spam" || record.spamBlocked) {
    outcome = "Spam blocked — no owner alert";
  } else {
    outcome = record.unbookedReason?.trim() || "Callback needed";
  }

  const priority =
    record.priorityEscalation ||
    record.callerSentiment === "urgent" ||
    record.callerSentiment === "frustrated"
      ? " PRIORITY"
      : "";

  return `${business}: ${caller}, ${phone}${postcode}. ${fault}. ${outcome}.${priority}`.replace(
    /\s+/g,
    " "
  ).trim();
}
