import type { CallRecord, ResolvedConfig, SpendStatus } from "../types/index.js";

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function computeAverageServiceValueGbp(config: ResolvedConfig): number {
  const priced = config.services
    .map((s) => s.fixedPriceGbp)
    .filter((p): p is number => typeof p === "number" && p > 0);
  if (priced.length === 0) return 95;
  return Math.round(priced.reduce((sum, p) => sum + p, 0) / priced.length);
}

export function renderDashboardHtml(params: {
  config: ResolvedConfig;
  calls: CallRecord[];
  unbookedLeads: CallRecord[];
  spend: SpendStatus;
}): string {
  const { config, calls, unbookedLeads, spend } = params;
  const pct = Math.min(100, Math.round(spend.ratio * 100));

  const bookedCount = calls.filter((c) => c.booked).length;
  const avgServiceValueGbp = computeAverageServiceValueGbp(config);
  const estimatedRecoveredRevenueGbp = bookedCount * avgServiceValueGbp;
  const spamBlockedCount = calls.filter((c) => c.category === "Spam").length;
  const angryDeescalatedCount = calls.filter(
    (c) => c.angerLevel === "angry" || c.angerLevel === "frustrated" || c.deescalationTriggered
  ).length;

  const callRows =
    calls.length === 0
      ? '<tr><td colspan="7" style="text-align:center;color:#666;">No calls logged yet.</td></tr>'
      : calls
          .map((c) => {
            const angerBadge =
              c.angerLevel === "angry"
                ? ' <span class="badge badge-angry">Angry — De-escalated</span>'
                : c.angerLevel === "frustrated" || c.deescalationTriggered
                  ? ' <span class="badge badge-warn">Frustrated — De-escalated</span>'
                  : "";
            const photoCount = c.uploadedPhotos?.length ?? 0;
            const photoBadge =
              photoCount > 0
                ? `<span class="badge badge-photo">📷 ${photoCount} photo${photoCount === 1 ? "" : "s"}</span>`
                : "—";
            return `<tr>
        <td><strong>${esc(c.category)}</strong>${angerBadge}</td>
        <td>${esc(c.callerName ?? "Unknown")}<br><small>${esc(c.callerPhone)}</small></td>
        <td>${esc(c.postcode ?? "—")}</td>
        <td>${esc(c.serviceRequested ?? "—")}</td>
        <td>${c.booked ? "Booked (" + esc(c.bookingId) + ")" : esc(c.unbookedReason ?? "Follow-up")}</td>
        <td>${photoBadge}</td>
        <td>£${c.estimatedCostGbp.toFixed(2)}</td>
      </tr>`;
          })
          .join("");

  const unbookedRows =
    unbookedLeads.length === 0
      ? "<p>No unbooked leads awaiting recovery.</p>"
      : `<ul>${unbookedLeads
          .map(
            (l) =>
              `<li><strong>${esc(l.callerName ?? l.callerPhone)}</strong> (${esc(l.callerPhone)}) — ${esc(l.unbookedReason ?? "Did not complete booking")}</li>`
          )
          .join("")}</ul>`;

  return `<!doctype html>
<html lang="en-GB">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${esc(config.companyName)} — AI Receptionist Dashboard</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 20px; background: #f5f7fa; color: #1a202c; }
    .card { background: #fff; border-radius: 10px; padding: 18px; margin-bottom: 18px; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 14px; margin-bottom: 18px; }
    .kpi { background: #fff; border-radius: 10px; padding: 16px; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
    .kpi-label { font-size: 12px; color: #4a5568; text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-value { font-size: 26px; font-weight: 700; margin-top: 6px; color: #1a202c; }
    .kpi-sub { font-size: 12px; color: #718096; margin-top: 4px; }
    h1, h2 { margin-top: 0; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #e2e8f0; }
    .badge { display: inline-block; padding: 3px 8px; border-radius: 6px; background: #edf2f7; font-size: 12px; }
    .badge-angry { background: #fed7d7; color: #9b2c2c; font-weight: 600; }
    .badge-warn { background: #feebc8; color: #9c4221; font-weight: 600; }
    .badge-photo { background: #ebf8ff; color: #2b6cb0; font-weight: 600; }
    .bar { height: 10px; background: #e2e8f0; border-radius: 5px; overflow: hidden; margin-top: 6px; }
    .bar-fill { height: 100%; background: ${spend.capReached ? "#e53e3e" : spend.warningTriggered ? "#dd6b20" : "#3182ce"}; width: ${pct}%; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${esc(config.companyName)} — AI Receptionist</h1>
    <span class="badge">Pack: ${esc(config.pack.name)}</span>
    <span class="badge">Voice: ${esc(config.voice.ttsProvider)} (${esc(config.voice.language)})</span>
    <span class="badge">Retention: ${config.retention.audioDays}d audio/transcript</span>
  </div>

  <div class="kpi-grid">
    <div class="kpi">
      <div class="kpi-label">Est. Recovered Revenue</div>
      <div class="kpi-value">£${estimatedRecoveredRevenueGbp}</div>
      <div class="kpi-sub">${bookedCount} booking${bookedCount === 1 ? "" : "s"} × £${avgServiceValueGbp} avg job</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">Spam Blocked</div>
      <div class="kpi-value">${spamBlockedCount}</div>
      <div class="kpi-sub">Robocalls &amp; sales filtered</div>
    </div>
    <div class="kpi">
      <div class="kpi-label">De-escalated Callers</div>
      <div class="kpi-value">${angryDeescalatedCount}</div>
      <div class="kpi-sub">Angry / frustrated handled calmly</div>
    </div>
  </div>

  <div class="card">
    <h2>Monthly Spend-Cap Guard (GBP)</h2>
    <p>£${spend.totalGbp.toFixed(2)} of £${spend.monthlyLimitGbp.toFixed(2)} (${pct}%) ${spend.capReached ? "— <strong>CAP REACHED (Failover Mode Active)</strong>" : spend.warningTriggered ? "— <strong>80% Warning Triggered</strong>" : ""}</p>
    <div class="bar"><div class="bar-fill"></div></div>
  </div>

  <div class="card">
    <h2>Unbooked-Lead Recovery (${unbookedLeads.length})</h2>
    ${unbookedRows}
  </div>

  <div class="card">
    <h2>Recent Calls (${calls.length})</h2>
    <table>
      <thead><tr><th>Category</th><th>Caller</th><th>Postcode</th><th>Service</th><th>Status</th><th>Photos</th><th>Est. Cost</th></tr></thead>
      <tbody>${callRows}</tbody>
    </table>
  </div>
</body>
</html>`;
}
