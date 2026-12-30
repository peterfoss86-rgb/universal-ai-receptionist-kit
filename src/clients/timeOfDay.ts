/** UK time-of-day greeting for {{timeOfDayGreeting}} in client templates. */
export function timeOfDayGreeting(now: Date, timeZone = "Europe/London"): string {
  const zone = timeZone.trim() || "Europe/London";
  const hourText = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "numeric",
    hourCycle: "h23",
  }).format(now);
  const hour = Number(hourText);
  if (!Number.isFinite(hour) || hour < 12) return "good morning";
  if (hour < 18) return "good afternoon";
  return "good evening";
}
