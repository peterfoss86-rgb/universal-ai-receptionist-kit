import type { CallRecord, ClientProfile, ResolvedConfig, SpendStatus } from "../types/index.js";
import { TRADE_PRESETS } from "../clients/presets.js";
import type { ClientRoiReport } from "./roi.js";
import { isSpamCall } from "../triage/spamGuard.js";
import { buildForwardingGuide, buildGoLiveChecklist, renderGoLiveHtml } from "./goLive.js";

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

function productLabel(client: ClientProfile): string {
  return client.productTier === "text_back" ? "Missed-Call Text-Back Kit" : "Managed AI Receptionist";
}

function industryLabel(client: ClientProfile): string {
  const pack = client.config.industryPack;
  const preset = TRADE_PRESETS.find((p) => p.industryPack === pack);
  if (pack === "hvac-uk") return "Heating & Plumbing";
  if (pack === "salon-uk") return "Hair & Barber Shop";
  if (pack === "garage-uk") return "Garage & MOT";
  if (pack === "dental-uk") return "Dental / Clinic";
  return preset?.label ?? "Local business";
}

export function renderDashboardHtml(params: {
  config: ResolvedConfig;
  calls: CallRecord[];
  unbookedLeads: CallRecord[];
  spend: SpendStatus;
  clients?: ClientProfile[];
  activeDemoClientId?: string | null;
  webhooks?: { voiceIncoming: string; voiceStatus: string; smsIncoming: string };
  demoNumberDisplay?: string;
  roiReports?: ClientRoiReport[];
  ownerAlertsDryRun?: boolean;
}): string {
  const { config, calls, unbookedLeads, spend } = params;
  const clients = params.clients ?? [];
  const activeDemoClientId = params.activeDemoClientId ?? null;
  const webhooks = params.webhooks ?? {
    voiceIncoming: `${config.publicBaseUrl}/twilio/voice/incoming`,
    voiceStatus: `${config.publicBaseUrl}/twilio/voice/status`,
    smsIncoming: `${config.publicBaseUrl}/twilio/sms/incoming`,
  };
  const demoNumberDisplay = params.demoNumberDisplay ?? "07427 135 413";
  const roiReports = params.roiReports ?? [];
  const ownerAlertsDryRun = params.ownerAlertsDryRun ?? true;
  const pct = Math.min(100, Math.round(spend.ratio * 100));
  const activeDemo = clients.find((c) => c.id === activeDemoClientId);

  const bookedCount = calls.filter((c) => c.booked && !isSpamCall(c)).length;
  const avgServiceValueGbp = computeAverageServiceValueGbp(config);
  const estimatedRecoveredRevenueGbp = bookedCount * avgServiceValueGbp;
  const spamBlockedCount = calls.filter((c) => isSpamCall(c)).length;
  const angryDeescalatedCount = calls.filter(
    (c) => c.angerLevel === "angry" || c.angerLevel === "frustrated" || c.deescalationTriggered
  ).length;

  const callRows =
    calls.length === 0
      ? '<tr><td colspan="9" style="text-align:center;color:#666;">No calls logged yet.</td></tr>'
      : calls
          .map((c) => {
            const spamCall = isSpamCall(c);
            const angerBadge = spamCall
              ? ""
              : c.angerLevel === "angry"
                ? ' <span class="badge badge-angry">Angry — De-escalated</span>'
                : c.angerLevel === "frustrated" || c.deescalationTriggered
                  ? ' <span class="badge badge-warn">Frustrated — De-escalated</span>'
                  : "";
            const priorityBadge =
              !spamCall &&
              (c.priorityEscalation || c.callerSentiment === "urgent" || c.callerSentiment === "frustrated")
                ? ' <span class="badge badge-priority">Priority / Frustrated</span>'
                : "";
            const photoCount = c.uploadedPhotos?.length ?? 0;
            const photoBadge =
              photoCount > 0
                ? `<span class="badge badge-photo">📷 ${photoCount} photo${photoCount === 1 ? "" : "s"}</span>`
                : "—";
            const summary = spamCall
              ? '<span class="muted">Spam blocked — owner not alerted</span>'
              : c.ownerSummarySms
                ? `<div class="summary-box"><div>${esc(c.ownerSummarySms)}</div>
                  <div class="btn-row">
                    <button type="button" class="btn btn-copy" data-copy="${esc(c.ownerSummarySms)}">Copy Summary</button>
                    <span class="badge ${c.ownerAlertDryRun === false ? "badge-live" : "badge-warn"}">${c.ownerAlertDryRun === false ? "Live alert" : "Dry-run alert"}</span>
                  </div></div>`
                : "—";
            const blockBtn = spamCall
              ? ""
              : `<button type="button" class="btn btn-danger" data-action="block-spam" data-call-sid="${esc(c.callSid)}" data-client-id="${esc(c.clientId ?? "")}" data-phone="${esc(c.callerPhone)}">Block Spam Number</button>`;
            return `<tr>
        <td><strong>${esc(c.category)}</strong>${angerBadge}${priorityBadge}</td>
        <td>${esc(c.companyName ?? "—")}</td>
        <td>${esc(c.callerName ?? "Unknown")}<br><small>${esc(c.callerPhone)}</small>${blockBtn ? `<div class="btn-row">${blockBtn}</div>` : ""}</td>
        <td>${esc(c.postcode ?? "—")}</td>
        <td>${esc(c.serviceRequested ?? "—")}</td>
        <td>${spamCall ? esc(c.unbookedReason ?? "Spam blocked") : c.booked ? "Booked (" + esc(c.bookingId) + ")" : esc(c.unbookedReason ?? "Follow-up")}</td>
        <td>${summary}${c.callSummary ? `<div class="muted">${esc(c.callSummary)}</div>` : ""}${
                c.recordingUrl && !c.audioPurged
                  ? `<div><a href="${esc(c.recordingUrl)}">Play recording</a></div>`
                  : ""
              }${
                c.transcript?.length
                  ? `<details><summary>Transcript</summary><pre>${esc(c.transcript.map((t) => t.speaker + ": " + t.text).join("\n"))}</pre></details>`
                  : ""
              }${
                c.booked
                  ? `<div class="btn-row"><button type="button" class="btn" data-action="review-request" data-call-sid="${esc(c.callSid)}">Send review request</button></div>`
                  : ""
              }</td>
        <td>${photoBadge}</td>
        <td>£${c.estimatedCostGbp.toFixed(2)}</td>
      </tr>`;
          })
          .join("");

  const roiCards =
    roiReports.length === 0
      ? "<p>No clients yet. Add a shop to see monthly jobs saved.</p>"
      : roiReports
          .map((roi) => {
            const roiLabel =
              roi.netRoiGbp >= 0
                ? `estimated £${roi.netRoiGbp} ahead of the monthly fee`
                : `estimated £${Math.abs(roi.netRoiGbp)} still to recover this month`;
            const jobValueNote = roi.usedDefaultAverageJobValue
              ? `Estimate using the default assumption of £${roi.averageJobValueGbp} average job value`
              : roi.averageJobValueSource === "service_prices"
                ? `Estimate using this client's service prices (£${roi.averageJobValueGbp} average)`
                : `Estimate using this client's average job value of £${roi.averageJobValueGbp}`;
            const feeNote = roi.usedDefaultMonthlyFee
              ? `Default assumption: £${roi.monthlyFeeGbp} monthly fee`
              : `Monthly fee £${roi.monthlyFeeGbp}`;
            return `<article class="roi-card">
        <h3>${esc(roi.companyName)}</h3>
        <p class="muted">Monthly ROI &amp; Jobs Saved · ${esc(roi.monthKey)} · figures are estimates</p>
        <div class="roi-grid">
          <div><strong>${roi.genuineCallsAnswered}</strong><span>Genuine calls answered</span></div>
          <div><strong>${roi.spamBlocked}</strong><span>Spam blocked</span></div>
          <div><strong>${roi.bookingsCaptured}</strong><span>Bookings captured</span></div>
          <div><strong>£${roi.estimatedJobValueSavedGbp}</strong><span>Estimated job value saved</span></div>
        </div>
        <p>${esc(jobValueNote)}. ${esc(feeNote)}. Estimated net ROI <strong>£${roi.netRoiGbp}</strong> · ${esc(roiLabel)}</p>
      </article>`;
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

  const clientCards =
    clients.length === 0
      ? "<p>No clients yet. Use Add New Client to set up the first shop.</p>"
      : clients
          .map((client) => {
            const live = client.id === activeDemoClientId;
            const numberLabel = client.twilioNumber
              ? esc(client.twilioNumber)
              : "Using Demo Number";
            const goLiveNumber = client.twilioNumber || "07427135413";
            const goLiveHtml = renderGoLiveHtml({
              client,
              steps: buildGoLiveChecklist({ client, calls }),
              guide: buildForwardingGuide(goLiveNumber.startsWith("+") ? goLiveNumber : `+44${goLiveNumber.replace(/\D/g, "").replace(/^0/, "")}`, 20),
            });
            return `<article class="client-card" data-client-id="${esc(client.id)}">
        <div class="client-card-top">
          <div>
            <h3>${esc(client.config.companyName)}</h3>
            <p class="muted">${esc(industryLabel(client))} · ${esc(client.config.ownerName)}</p>
            <p class="muted">${esc(productLabel(client))}</p>
          </div>
          ${client.reviewStatus === "awaiting_review" ? '<span class="badge badge-warn">Awaiting your review</span>' : ""}
          ${client.onboardingStatus === "draft" ? '<span class="badge badge-warn">Draft — not live</span>' : ""}
          ${live ? '<span class="badge badge-live">Live on Demo Number</span>' : ""}
        </div>
        <p><strong>Phone line:</strong> ${numberLabel}</p>
        <p class="muted">Hours: ${esc(client.config.businessHours.start)}–${esc(client.config.businessHours.end)}</p>
        <div class="btn-row">
          <button type="button" class="btn" data-action="edit" data-id="${esc(client.id)}">Edit</button>
          ${
            client.isDefault
              ? ""
              : `<button type="button" class="btn btn-danger" data-action="delete" data-id="${esc(client.id)}">Delete</button>`
          }
          ${
            live
              ? ""
              : `<button type="button" class="btn btn-live" data-action="set-demo" data-id="${esc(client.id)}">Test Live on Demo Number</button>`
          }
          ${
            client.productTier === "text_back"
              ? `<button type="button" class="btn btn-primary" data-action="upgrade" data-id="${esc(client.id)}">Upgrade to AI Receptionist</button>`
              : ""
          }
        </div>
        <div class="webhook-row">
          <button type="button" class="btn btn-copy" data-copy="${esc(webhooks.voiceIncoming)}">Copy Voice Incoming</button>
          <button type="button" class="btn btn-copy" data-copy="${esc(webhooks.voiceStatus)}">Copy Voice Status</button>
          <button type="button" class="btn btn-copy" data-copy="${esc(webhooks.smsIncoming)}">Copy SMS Incoming</button>
        </div>
        ${goLiveHtml}
        <div class="btn-row">
          <button type="button" class="btn" data-action="confirm-forwarding" data-id="${esc(client.id)}">Mark forwarding done</button>
          <button type="button" class="btn btn-primary" data-action="send-setup" data-id="${esc(client.id)}">Send setup link to client</button>
        </div>
      </article>`;
          })
          .join("");

  const presetButtons = TRADE_PRESETS.map(
    (p) =>
      `<button type="button" class="preset-btn" data-preset="${esc(p.id)}">${esc(p.label)}</button>`
  ).join("");

  const boot = JSON.stringify({
    clients,
    activeDemoClientId,
    webhooks,
    presets: TRADE_PRESETS,
    demoNumberDisplay,
    goLive: clients.map((client) => ({
      clientId: client.id,
      steps: buildGoLiveChecklist({ client, calls }),
      forwarding: buildForwardingGuide(client.twilioNumber || "+447427135413", 20),
    })),
  }).replace(/</g, "\\u003c");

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
    h1, h2, h3 { margin-top: 0; }
    .table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; min-width: 720px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #e2e8f0; }
    .badge { display: inline-block; padding: 3px 8px; border-radius: 6px; background: #edf2f7; font-size: 12px; }
    .badge-angry { background: #fed7d7; color: #9b2c2c; font-weight: 600; }
    .badge-warn { background: #feebc8; color: #9c4221; font-weight: 600; }
    .badge-photo { background: #ebf8ff; color: #2b6cb0; font-weight: 600; }
    .badge-live { background: #c6f6d5; color: #22543d; font-weight: 700; }
    .badge-priority { background: #c53030; color: #fff; font-weight: 700; }
    .roi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; margin: 10px 0; }
    .roi-grid div { background: #f7fafc; border-radius: 8px; padding: 10px; }
    .roi-grid strong { display: block; font-size: 22px; }
    .roi-grid span { font-size: 12px; color: #4a5568; }
    .roi-card { border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px; }
    .summary-box { font-size: 13px; }
    .blocked-list { margin: 8px 0 0; padding-left: 18px; }
    .bar { height: 10px; background: #e2e8f0; border-radius: 5px; overflow: hidden; margin-top: 6px; }
    .bar-fill { height: 100%; background: ${spend.capReached ? "#e53e3e" : spend.warningTriggered ? "#dd6b20" : "#3182ce"}; width: ${pct}%; }
    .tabs { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; }
    .tab-btn { border: 0; background: #e2e8f0; color: #1a202c; padding: 12px 16px; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer; }
    .tab-btn.active { background: #2b6cb0; color: #fff; }
    .tab-panel { display: none; }
    .tab-panel.active { display: block; }
    .muted { color: #4a5568; }
    .btn-row, .webhook-row, .preset-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    .btn, .preset-btn { border: 0; border-radius: 8px; padding: 10px 12px; font-size: 14px; font-weight: 600; cursor: pointer; background: #edf2f7; display: inline-flex; align-items: center; justify-content: center; }
    .btn-primary { background: #2b6cb0; color: #fff; }
    .btn-live { background: #276749; color: #fff; }
    .btn-danger { background: #c53030; color: #fff; }
    .btn-copy { background: #2c5282; color: #fff; }
    .preset-btn { background: #ebf8ff; color: #2a4365; }
    .preset-btn.active { background: #2b6cb0; color: #fff; }
    .client-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; }
    .client-card { border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px; background: #fff; }
    .golive-card { margin-top: 12px; padding-top: 8px; border-top: 1px solid #e2e8f0; }
    .golive-list { padding-left: 18px; }
    .golive-step { margin: 8px 0; }
    .golive-step.done strong { color: #276749; }
    .forward-row { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; padding: 10px 0; border-top: 1px solid #edf2f7; }
    .forward-row code { font-size: 16px; word-break: break-all; }
    .client-card-top { display: flex; justify-content: space-between; gap: 8px; align-items: flex-start; }
    label { display: block; font-size: 13px; font-weight: 600; margin: 12px 0 6px; }
    input[type="text"], input[type="tel"], input[type="email"], input[type="time"], input[type="number"], textarea, select { width: 100%; box-sizing: border-box; padding: 10px; border: 1px solid #cbd5e0; border-radius: 8px; font-size: 15px; }
    .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
    .service-row { display: grid; grid-template-columns: 2fr 1fr 1fr auto; gap: 8px; margin-bottom: 8px; }
    .steps { display: grid; gap: 14px; }
    .step { border-left: 4px solid #2b6cb0; padding: 4px 0 4px 14px; }
    .wizard-step { display: none; }
    .wizard-step.active { display: block; }
    .day-btn.active { background: #2b6cb0; color: #fff; }
    .wizard-nav { position: sticky; bottom: 0; background: #fff; padding-top: 8px; }
    .banner { background: #ebf8ff; border-radius: 8px; padding: 12px 14px; margin-bottom: 14px; }
    #formStatus, #pageStatus { margin-top: 10px; font-weight: 600; overflow-wrap: anywhere; }
    @media (max-width: 720px) {
      .service-row { grid-template-columns: 1fr; }
      .btn, .preset-btn, .tab-btn { min-height: 44px; }
      .forward-row .btn { width: 100%; text-align: center; }
      body { padding: 12px; }
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>${esc(activeDemo?.config.companyName ?? config.companyName)} — AI Receptionist</h1>
    <span class="badge" id="packBadge">Pack: ${esc(activeDemo ? (activeDemo.config.industryPack === "hvac-uk" ? "UK Heating, Plumbing & Gas" : activeDemo.config.industryPack === "salon-uk" ? "UK Hair, Beauty & Aesthetics Salon" : activeDemo.config.industryPack === "garage-uk" ? "UK Garage, MOT & Vehicle Servicing" : activeDemo.config.industryPack === "dental-uk" ? "UK Dental Practice" : "Universal UK Service & General Business") : config.pack.name)}</span>
    <span class="badge">Voice: ${esc(config.voice.ttsProvider)} (${esc(config.voice.language)})</span>
    <span class="badge">Retention: ${config.retention.audioDays}d audio/transcript</span>
    <span class="badge">Demo number: ${esc(demoNumberDisplay)}</span>
  </div>

  <div class="tabs" role="tablist">
    <button type="button" class="tab-btn active" data-tab="calls">Live Calls</button>
    <button type="button" class="tab-btn" data-tab="clients">Clients &amp; Add New Client</button>
    <button type="button" class="tab-btn" data-tab="walkthrough">In-Shop Walkthrough</button>
  </div>
  <div id="pageStatus" class="muted"></div>

  <section id="tab-calls" class="tab-panel active">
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
      <h2>Monthly ROI &amp; Jobs Saved</h2>
      <p class="muted">A simple monthly report you can text the owner. Job value and net ROI are estimates. If a shop has no average job value or monthly fee saved, the card uses the default assumptions of £180 average job value and £149 monthly fee.</p>
      <div class="client-grid">${roiCards}</div>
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
      <h2>Callback queue</h2>
      <p class="muted">Callers who asked for a ring-back, plus voicemails. Mark them done when you have called.</p>
      <div id="callbackQueue"><p>Open this dashboard after a callback request to see the queue.</p></div>
    </div>

    <div class="card">
      <h2>Recent Calls (${calls.length})</h2>
      <p><input id="callSearch" type="text" placeholder="Search calls, transcripts, names or numbers" /></p>
      <p><a class="btn" href="/api/export/calls.csv">Download call log CSV</a></p>
      <div class="table-wrap">
      <table>
        <thead><tr><th>Category</th><th>Business</th><th>Caller</th><th>Postcode</th><th>Service</th><th>Status</th><th>Owner summary</th><th>Photos</th><th>Est. Cost</th></tr></thead>
        <tbody>${callRows}</tbody>
      </table>
      </div>
    </div>
  </section>

  <section id="tab-clients" class="tab-panel">
    <div class="card">
      <div class="client-card-top">
        <div>
          <h2>Clients &amp; Add New Client</h2>
          <p class="muted">Add a shop in about a minute. No coding. Then test them live on ${esc(demoNumberDisplay)}.</p>
        </div>
        <button type="button" class="btn btn-primary" id="addClientBtn">+ Add New Client</button>
        <button type="button" class="btn" id="inviteClientBtn">Invite customer to set up</button>
      </div>
      <div class="banner">
        Currently answering the demo number as: <strong id="activeDemoName">${esc(activeDemo?.config.companyName ?? config.companyName)}</strong>
      </div>
      <div id="clientGrid" class="client-grid">${clientCards}</div>
    </div>

    <div class="card" id="wizardCard" hidden>
      <h2 id="wizardTitle">New client</h2>
      <p class="muted" id="wizardStepLabel">Step 1 of 6</p>
      <p class="muted">Tap through each step. Saving keeps this as a draft until you press Go live.</p>
      <input type="hidden" id="wizardClientId" />
      <section class="wizard-step active" data-wizard-step="1">
        <h3>Business name and type</h3>
        <label for="wizardCompanyName">Business name</label>
        <input id="wizardCompanyName" type="text" placeholder="e.g. Harbour Dental Care" />
        <label>Business type</label>
        <div class="preset-row" id="wizardPresetRow">${presetButtons}</div>
      </section>
      <section class="wizard-step" data-wizard-step="2">
        <h3>Opening hours</h3>
        <p class="muted">Tap the days they are open, then set the times.</p>
        <div class="preset-row" id="wizardDayRow"></div>
        <div class="btn-row">
          <button type="button" class="btn" id="wizardHoursWeekdays">Weekdays</button>
          <button type="button" class="btn" id="wizardHoursSat">Weekdays + Saturday</button>
          <button type="button" class="btn" id="wizardHoursAll">Every day</button>
        </div>
        <label for="wizardHoursStart">Opens</label>
        <input id="wizardHoursStart" type="time" value="09:00" />
        <label for="wizardHoursEnd">Closes</label>
        <input id="wizardHoursEnd" type="time" value="17:30" />
        <label><input type="checkbox" id="wizardSatDifferent" /> Saturday has different hours</label>
        <div class="form-grid" id="wizardSatHours" hidden>
          <div>
            <label for="wizardSatStart">Saturday opens</label>
            <input id="wizardSatStart" type="time" value="09:00" />
          </div>
          <div>
            <label for="wizardSatEnd">Saturday closes</label>
            <input id="wizardSatEnd" type="time" value="13:00" />
          </div>
        </div>
      </section>
      <section class="wizard-step" data-wizard-step="3">
        <h3>Services and prices</h3>
        <p class="muted">Prices are optional.</p>
        <div id="wizardServicesBox"></div>
        <button type="button" class="btn" id="wizardAddServiceBtn">+ Add another service</button>
      </section>
      <section class="wizard-step" data-wizard-step="4">
        <h3>Owner mobile and transfer number</h3>
        <label for="wizardOwnerMobile">Owner's UK mobile</label>
        <input id="wizardOwnerMobile" type="tel" placeholder="07700 900123" />
        <label for="wizardTransferNumber">Transfer number</label>
        <input id="wizardTransferNumber" type="tel" placeholder="Leave blank to use the owner mobile" />
        <label for="wizardOwnerEmail">Owner email (optional)</label>
        <input id="wizardOwnerEmail" type="email" placeholder="owner@example.co.uk" />
      </section>
      <section class="wizard-step" data-wizard-step="5">
        <h3>Ring-first and greeting</h3>
        <label><input type="checkbox" id="wizardRingFirstEnabled" /> Ring the business first before the AI answers</label>
        <label for="wizardRingFirstSeconds">Ring first for (seconds)</label>
        <input id="wizardRingFirstSeconds" type="number" min="5" max="60" value="20" />
        <label for="wizardGreeting">Greeting</label>
        <textarea id="wizardGreeting" rows="3"></textarea>
        <p class="muted">The greeting must include the company name.</p>
      </section>
      <section class="wizard-step" data-wizard-step="6">
        <h3>Review</h3>
        <div id="wizardReview" class="muted"></div>
      </section>
      <section class="wizard-step" data-wizard-step="7">
        <h3>Go live</h3>
        <p>This client is saved as a draft. They will not take real calls until you press Go live.</p>
        <div id="wizardGoLiveBox"></div>
        <div class="btn-row">
          <button type="button" class="btn" id="wizardTextOwnerBtn">Text setup link</button>
          <button type="button" class="btn" id="wizardEmailOwnerBtn">Email setup link</button>
          <button type="button" class="btn btn-live" id="wizardGoLiveBtn">Go live</button>
        </div>
      </section>
      <div class="btn-row wizard-nav">
        <button type="button" class="btn" id="wizardBackBtn">Back</button>
        <button type="button" class="btn btn-primary" id="wizardNextBtn">Next</button>
        <button type="button" class="btn" id="wizardCancelBtn">Cancel</button>
      </div>
      <div id="wizardStatus"></div>
    </div>

    <div class="card" id="clientFormCard" hidden>
      <h2 id="formTitle">Add New Client</h2>
      <p class="muted">Pick a trade preset, then change the shop name, owner mobile, area, and prices.</p>
      <div class="preset-row" id="presetRow">${presetButtons}</div>
      <label>Product</label>
      <div class="preset-row" id="productRow">
        <button type="button" class="preset-btn" data-product="text_back">Missed-Call Text-Back Kit</button>
        <button type="button" class="preset-btn active" data-product="ai_receptionist">Managed AI Receptionist</button>
      </div>
      <form id="clientForm">
        <input type="hidden" id="productTier" value="ai_receptionist" />
        <input type="hidden" id="clientId" />
        <input type="hidden" id="presetId" />
        <div class="form-grid">
          <div>
            <label for="companyName">Business name</label>
            <input id="companyName" name="companyName" type="text" required placeholder="e.g. Paignton Plumbing Ltd" />
          </div>
          <div>
            <label for="ownerName">Owner name</label>
            <input id="ownerName" name="ownerName" type="text" placeholder="e.g. Sarah Jones" />
          </div>
          <div>
            <label for="ownerPhone">Owner mobile</label>
            <input id="ownerPhone" name="ownerPhone" type="text" required placeholder="e.g. 07700 900123" />
          </div>
          <div>
            <label for="serviceArea">Town or postcodes covered</label>
            <input id="serviceArea" name="serviceArea" type="text" placeholder="e.g. TQ3, TQ4, Paignton" />
          </div>
          <div>
            <label for="openingHours">Opening hours</label>
            <input id="openingHours" name="openingHours" type="text" placeholder="e.g. Mon-Fri 08:00-18:00" />
          </div>
          <div>
            <label for="twilioNumber">Own UK Twilio number (optional)</label>
            <input id="twilioNumber" name="twilioNumber" type="text" placeholder="Leave blank to use the demo number" />
          </div>
          <div>
            <label for="monthlyFeeGbp">Monthly fee (£)</label>
            <input id="monthlyFeeGbp" name="monthlyFeeGbp" type="text" placeholder="149" />
          </div>
          <div>
            <label for="averageJobValueGbp">Average job value (£)</label>
            <input id="averageJobValueGbp" name="averageJobValueGbp" type="text" placeholder="Uses service prices, or 180" />
          </div>
        </div>
        <label><input type="checkbox" id="spamGuardEnabled" checked /> Block spam and robocalls for this client</label>
        <label for="spamBlocklistText">Blocked spam numbers</label>
        <textarea id="spamBlocklistText" name="spamBlocklistText" rows="3" placeholder="One UK number per line, e.g. 07700 900999"></textarea>
        <ul id="blockedNumbersList" class="blocked-list"></ul>
        <label for="greeting">Greeting (optional)</label>
        <textarea id="greeting" name="greeting" rows="2" placeholder="Leave blank to use the preset greeting"></textarea>
        <h3>Optional extras (safe dry-run until you add accounts)</h3>
        <p class="muted">Leave these off unless you need them. Nothing here can break the normal call flow.</p>
        <div class="form-grid">
          <div>
            <label for="calendarProvider">Diary</label>
            <select id="calendarProvider">
              <option value="mock">Built-in diary</option>
              <option value="google">Google Calendar</option>
              <option value="outlook">Outlook / Microsoft 365</option>
            </select>
          </div>
          <div>
            <label for="jobSoftware">Job software / CRM</label>
            <select id="jobSoftware">
              <option value="none">None</option>
              <option value="webhook">Webhook / Zapier</option>
              <option value="servicem8">ServiceM8</option>
              <option value="jobber">Jobber</option>
              <option value="powerednow">Powered Now</option>
            </select>
          </div>
          <div>
            <label for="jobWebhookUrl">Job webhook URL</label>
            <input id="jobWebhookUrl" type="text" placeholder="https://hooks.zapier.com/..." />
          </div>
          <div>
            <label for="whatsappSender">WhatsApp sender (optional)</label>
            <input id="whatsappSender" type="text" placeholder="+447700900900" />
          </div>
          <div>
            <label for="stripePaymentLinkUrl">Deposit / payment link</label>
            <input id="stripePaymentLinkUrl" type="text" placeholder="https://buy.stripe.com/..." />
          </div>
          <div>
            <label for="reviewUrl">Review link</label>
            <input id="reviewUrl" type="text" placeholder="https://g.page/r/..." />
          </div>
          <div>
            <label for="transferNumber">Transfer / on-call number</label>
            <input id="transferNumber" type="text" placeholder="07700 900123" />
          </div>
          <div>
            <label for="allowedLanguages">Languages (comma separated)</label>
            <input id="allowedLanguages" type="text" placeholder="en-GB, cy-GB, pl-PL, ur-IN" />
          </div>
        </div>
        <label><input type="checkbox" id="whatsappEnabled" /> Send summaries and confirmations by WhatsApp, with SMS fallback</label>
        <label><input type="checkbox" id="recordingEnabled" /> Record calls (off by default; UK GDPR consent line is spoken)</label>
        <label for="recordingConsentLine">Recording consent line</label>
        <textarea id="recordingConsentLine" rows="2" placeholder="This call is recorded so we can confirm your booking..."></textarea>
        <label><input type="checkbox" id="multilingualEnabled" /> Detect the caller's language and reply in it</label>
        <label><input type="checkbox" id="afterHoursModeEnabled" /> After-hours / holiday message</label>
        <label for="afterHoursMessage">After-hours message</label>
        <textarea id="afterHoursMessage" rows="2"></textarea>
        <label for="holidayDates">Holiday dates (YYYY-MM-DD, one per line)</label>
        <textarea id="holidayDates" rows="2"></textarea>
        <label><input type="checkbox" id="missedCallTextBackEnabled" checked /> Missed-call text-back</label>
        <label><input type="checkbox" id="voicemailEnabled" /> Voicemail fallback if the AI cannot take the call</label>
        <label><input type="checkbox" id="ringFirstEnabled" /> Ring the business first: ring the owner or staff phone before the AI answers (off by default)</label>
        <p class="muted">If this is off, the AI answers immediately and the owner's phone is not rung first.</p>
        <label><input type="checkbox" id="liveCalendarWrites" checked /> Write bookings to the connected Google or Outlook calendar, even while texts and transfers stay in dry-run</label>
        <div class="form-grid">
          <div>
            <label for="ringFirstNumber">Ring-first phone (optional)</label>
            <input id="ringFirstNumber" type="text" placeholder="Leave blank to use the transfer number or owner mobile" />
          </div>
          <div>
            <label for="ringFirstSeconds">Ring for (seconds, default 20)</label>
            <input id="ringFirstSeconds" type="number" min="5" max="60" placeholder="20" />
          </div>
          <div>
            <label for="ringTone">Ringtone callers hear</label>
            <select id="ringTone">
              <option value="uk">United Kingdom (default)</option>
              <option value="ie">Ireland</option>
              <option value="au">Australia</option>
              <option value="us">United States</option>
            </select>
          </div>
        </div>
        <p class="muted">Whoever answers must press 1 to accept, so a voicemail pickup never takes the call. If nobody answers, it's busy or declined, the AI receptionist takes over.</p>
        <label><input type="checkbox" id="humanHandoverEnabled" checked /> Smart human handover: put the caller through to a person if they ask, are frustrated, aren't understood twice, or it's an emergency</label>
        <label for="handoverNumbers">Handover numbers, tried in order (one per line)</label>
        <textarea id="handoverNumbers" rows="2" placeholder="Leave blank to use the transfer number, on-call number, then owner mobile"></textarea>
        <div class="form-grid">
          <div>
            <label for="handoverTimeoutSeconds">Ring each person for (seconds, default 20)</label>
            <input id="handoverTimeoutSeconds" type="number" min="5" max="60" placeholder="20" />
          </div>
          <div>
            <label for="afterHoursHandover">Out of hours</label>
            <select id="afterHoursHandover">
              <option value="message">Take a message and arrange a callback</option>
              <option value="on_call">Transfer to the on-call number</option>
            </select>
          </div>
        </div>
        <label><input type="checkbox" id="jobWebhookEnabled" /> Send a JSON job card to the webhook on booking or cancel</label>
        <label for="faqKnowledge">FAQ / knowledge box</label>
        <textarea id="faqKnowledge" rows="4" placeholder="Parking is behind the shop. We take card and bank transfer."></textarea>
        <label for="customScript">Custom script / playbook</label>
        <textarea id="customScript" rows="3" placeholder="Always ask whether they are a new or returning customer."></textarea>
        <label for="qualificationQuestions">Lead qualification questions (one per line)</label>
        <textarea id="qualificationQuestions" rows="3"></textarea>
        <label for="staffDiaries">Staff diaries (one per line: Name | calendar id | phone)</label>
        <textarea id="staffDiaries" rows="3" placeholder="Sarah | primary | 07700 900111"></textarea>
        <label for="ownerEmail">Owner email for the setup link (optional)</label>
        <input id="ownerEmail" type="text" placeholder="owner@example.co.uk" />
        <div class="btn-row" id="calendarConnectRow">
          <a class="btn" id="connectGoogleBtn" href="#">Connect Google Calendar</a>
          <a class="btn" id="connectOutlookBtn" href="#">Connect Outlook</a>
        </div>
        <p class="muted" id="calendarHelp">If the connect buttons say the server is not set up, the built-in diary is used until Google or Microsoft app keys are added. If Google says this app is not verified, tap Advanced, then continue. That warning is normal until Google finishes reviewing the calendar app.</p>
        <label>Services, prices and appointment length</label>
        <div id="servicesBox"></div>
        <button type="button" class="btn" id="addServiceBtn">+ Add another service</button>
        <div class="btn-row">
          <button type="submit" class="btn btn-primary" id="saveClientBtn">Save client</button>
          <button type="button" class="btn" id="cancelFormBtn">Cancel</button>
        </div>
        <div id="formStatus"></div>
      </form>
    </div>
  </section>

  <section id="tab-walkthrough" class="tab-panel">
    <div class="card">
      <h2>In-Shop Walkthrough</h2>
      <p>A simple 4-step checklist for walking into a local shop or trade business with your laptop.</p>
      <div class="steps">
        <div class="step">
          <h3>1. 60-Second Setup</h3>
          <p>Open <strong>Clients &amp; Add New Client</strong>, tap <strong>+ Add New Client</strong>, pick a trade preset, then enter the shop name, opening hours, top services, and the owner’s mobile.</p>
        </div>
        <div class="step">
          <h3>2. Live Demo on the Spot</h3>
          <p>On their client card, tap <strong>Test Live on Demo Number</strong>. Ask the owner to call <strong>${esc(demoNumberDisplay)}</strong> from their own phone. If they chose the Text-Back Kit, they should get the missed-call text. If they chose the AI Receptionist, they can try booking a job or changing a time.</p>
        </div>
        <div class="step">
          <h3>3. Simple UK Pricing Guide</h3>
          <p><strong>Step 1 — Entry:</strong> Missed-Call Text-Back Kit at £79 or £300 one-off.</p>
          <p><strong>Step 2 — Full product:</strong> Managed AI Receptionist at £99–£199 a month, with the option to credit or waive setup on a 3-month commitment.</p>
        </div>
        <div class="step">
          <h3>4. Go Live on Their Own Number</h3>
          <p>When they sign up, add their UK Twilio number on the client card. Copy the 3 webhook links (Voice Incoming, Voice Status, SMS Incoming) and paste them into Twilio — or ask Grok Bot to wire it — then make one test call.</p>
        </div>
      </div>
      <h3>What this receptionist can do</h3>
      <ul>
        <li>Answer in the shop's own greeting, take a booking, and text a confirmation.</li>
        <li>Connect Google or Outlook so free slots are real, or use the built-in diary.</li>
        <li>Send WhatsApp if switched on, otherwise SMS. Failed extras never drop the call.</li>
        <li>Optional call recording with a spoken consent line, summaries, and 90-day tidy-up.</li>
        <li>Reply in Welsh, Polish, Romanian, Spanish, Punjabi, Urdu or French when allowed.</li>
        <li>Answer FAQs, take after-hours messages, send a deposit link, and text missed callers back.</li>
        <li>Transfer to a person, take voicemail, keep a callback queue, and export the call log.</li>
      </ul>
    </div>
    <div class="card">
      <h2>Under-10-Minute Verbal Shop Script</h2>
      <p class="muted">Read this out loud. Keep it short, plain, and on the clock.</p>
      <div class="steps">
        <div class="step">
          <h3>Minute 0–1 (The Hook)</h3>
          <p>“How many calls do you miss when you’re on a job or with a customer?”</p>
        </div>
        <div class="step">
          <h3>Minute 1–4 (60-Second Setup + Live Call)</h3>
          <p>Fill in their business with <strong>+ Add New Client</strong>. Click <strong>Test Live on Demo Number</strong>. Hand them <strong>${esc(demoNumberDisplay)}</strong> to call from their own phone, then ask them to try changing a booking time mid-call.</p>
        </div>
        <div class="step">
          <h3>Minute 4–7 (Two-Tier Close)</h3>
          <p><strong>Entry:</strong> £79 / £300 Missed-Call Text-Back Kit.</p>
          <p><strong>Full product:</strong> Managed AI Receptionist at £99–£199/mo + £249–£299 setup, or £0 setup on a 3-month commitment. If they already bought the £300 Turnkey kit, credit that amount when they upgrade.</p>
        </div>
        <div class="step">
          <h3>Minute 7–10 (Same-Day Go Live)</h3>
          <p>Assign a fresh UK Twilio number from Peter’s approved account, paste it into the client card, copy the 3 webhooks, then run one test call.</p>
        </div>
      </div>
    </div>
  </section>

  <script id="dashboard-boot" type="application/json">${boot}</script>
  <script>
    const boot = JSON.parse(document.getElementById("dashboard-boot").textContent || "{}");
    const token = new URLSearchParams(window.location.search).get("token") || "";
    const state = {
      clients: boot.clients || [],
      activeDemoClientId: boot.activeDemoClientId || null,
      webhooks: boot.webhooks || {},
      presets: boot.presets || [],
      goLive: boot.goLive || [],
    };

    function authHeaders(extra) {
      const headers = Object.assign({ "content-type": "application/json" }, extra || {});
      if (token) headers.authorization = "Bearer " + token;
      return headers;
    }

    function setStatus(id, message, isError) {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = message || "";
      el.style.color = isError ? "#c53030" : "#276749";
    }

    function showTab(name) {
      document.querySelectorAll(".tab-btn").forEach((btn) => btn.classList.toggle("active", btn.dataset.tab === name));
      document.querySelectorAll(".tab-panel").forEach((panel) => panel.classList.toggle("active", panel.id === "tab-" + name));
      setStatus("pageStatus", "");
    }

    const savedStatus = sessionStorage.getItem("dashboardStatus");
    if (savedStatus) {
      setStatus("pageStatus", savedStatus);
      sessionStorage.removeItem("dashboardStatus");
    }

    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => showTab(btn.dataset.tab));
    });

    function industryLabel(client) {
      const pack = client.config && client.config.industryPack;
      if (pack === "hvac-uk") return "Heating & Plumbing";
      if (pack === "salon-uk") return "Hair & Barber Shop";
      if (pack === "garage-uk") return "Garage & MOT";
      if (pack === "dental-uk") return "Dental / Clinic";
      return "Local business";
    }

    function packLabel(pack) {
      if (pack === "hvac-uk") return "UK Heating, Plumbing & Gas";
      if (pack === "salon-uk") return "UK Hair, Beauty & Aesthetics Salon";
      if (pack === "garage-uk") return "UK Garage, MOT & Vehicle Servicing";
      if (pack === "dental-uk") return "UK Dental Practice";
      return "Universal UK Service & General Business";
    }

    function renderClients() {
      const grid = document.getElementById("clientGrid");
      const active = state.clients.find((c) => c.id === state.activeDemoClientId);
      const nameEl = document.getElementById("activeDemoName");
      if (nameEl) nameEl.textContent = active ? active.config.companyName : "the default business";
      const heading = document.querySelector("h1");
      if (heading && active) heading.textContent = active.config.companyName + " — AI Receptionist";
      const packBadge = document.getElementById("packBadge");
      if (packBadge && active) packBadge.textContent = "Pack: " + packLabel(active.config.industryPack);
      if (!grid) return;
      if (!state.clients.length) {
        grid.innerHTML = "<p>No clients yet. Use Add New Client to set up the first shop.</p>";
        return;
      }
      grid.innerHTML = state.clients.map((client) => {
        const live = client.id === state.activeDemoClientId;
        const numberLabel = client.twilioNumber ? client.twilioNumber : "Using Demo Number";
        return '<article class="client-card">' +
          '<div class="client-card-top"><div><h3>' + escapeHtml(client.config.companyName) + '</h3>' +
          '<p class="muted">' + escapeHtml(industryLabel(client)) + " · " + escapeHtml(client.config.ownerName) + "</p>" +
          '<p class="muted">' + escapeHtml(client.productTier === "text_back" ? "Missed-Call Text-Back Kit" : "Managed AI Receptionist") + "</p></div>" +
          (client.reviewStatus === "awaiting_review" ? '<span class="badge badge-warn">Awaiting your review</span>' : "") +
          (client.onboardingStatus === "draft" ? '<span class="badge badge-warn">Draft — not live</span>' : "") +
          (live ? '<span class="badge badge-live">Live on Demo Number</span>' : "") +
          "</div>" +
          "<p><strong>Phone line:</strong> " + escapeHtml(numberLabel) + "</p>" +
          '<p class="muted">Hours: ' + escapeHtml((client.config.businessHours && client.config.businessHours.start) || "") + "–" + escapeHtml((client.config.businessHours && client.config.businessHours.end) || "") + "</p>" +
          '<div class="btn-row">' +
          (client.onboardingStatus === "draft" ? '<button type="button" class="btn btn-primary" data-action="resume-wizard" data-id="' + escapeHtml(client.id) + '">Resume setup</button>' : "") +
          (client.onboardingStatus === "draft" ? '<button type="button" class="btn btn-live" data-action="show-golive" data-id="' + escapeHtml(client.id) + '">Go live screen</button>' : "") +
          (client.onboardingStatus === "live" ? '<button type="button" class="btn" data-action="undo-golive" data-id="' + escapeHtml(client.id) + '">Undo go live</button>' : "") +
          '<button type="button" class="btn" data-action="invite-setup" data-id="' + escapeHtml(client.id) + '">Invite to self-setup</button>' +
          '<button type="button" class="btn" data-action="edit" data-id="' + escapeHtml(client.id) + '">Edit</button>' +
          '<button type="button" class="btn" data-action="confirm-forwarding" data-id="' + escapeHtml(client.id) + '">Mark forwarding done</button>' +
          '<button type="button" class="btn btn-primary" data-action="send-setup" data-id="' + escapeHtml(client.id) + '">Send setup link to client</button>' +
          (client.isDefault ? "" : '<button type="button" class="btn btn-danger" data-action="delete" data-id="' + escapeHtml(client.id) + '">Delete</button>') +
          (live ? "" : '<button type="button" class="btn btn-live" data-action="set-demo" data-id="' + escapeHtml(client.id) + '">Test Live on Demo Number</button>') +
          (client.productTier === "text_back" ? '<button type="button" class="btn btn-primary" data-action="upgrade" data-id="' + escapeHtml(client.id) + '">Upgrade to AI Receptionist</button>' : "") +
          "</div>" +
          '<div class="webhook-row">' +
          '<button type="button" class="btn btn-copy" data-copy="' + escapeHtml(state.webhooks.voiceIncoming || "") + '">Copy Voice Incoming</button>' +
          '<button type="button" class="btn btn-copy" data-copy="' + escapeHtml(state.webhooks.voiceStatus || "") + '">Copy Voice Status</button>' +
          '<button type="button" class="btn btn-copy" data-copy="' + escapeHtml(state.webhooks.smsIncoming || "") + '">Copy SMS Incoming</button>' +
          "</div>" + goLiveBlock(client) + "</article>";
      }).join("");
    }

    function goLiveBlock(client) {
      const info = (state.goLive || []).find((row) => row.clientId === client.id);
      if (!info) return "";
      const steps = (info.steps || []).map((step) => "<li>" + (step.done ? "✓ " : "○ ") + escapeHtml(step.label) + "<br><span class=\\"muted\\">" + escapeHtml(step.detail) + "</span></li>").join("");
      const fwd = info.forwarding || {};
      const tap = (code, label) => code ? '<div class="forward-row"><div><strong>' + escapeHtml(label) + '</strong><br><code>' + escapeHtml(code) + '</code></div><div class="btn-row"><a class="btn btn-primary" href="tel:' + encodeURIComponent(code) + '">Tap to dial</a><button type="button" class="btn btn-copy" data-copy="' + escapeHtml(code) + '">Copy</button></div></div>' : "";
      return '<section class="golive-card"><h3>Go live checklist</h3><ol class="golive-list">' + steps + "</ol><h4>UK call forwarding</h4><p>The Twilio number is already filled in: <strong>" + escapeHtml(fwd.displayNumber || "") + "</strong>.</p>" +
        tap(fwd.noAnswerCode, "Forward when there is no answer") +
        tap(fwd.busyCode, "Forward when the line is busy") +
        tap(fwd.unreachableCode, "Forward when the phone is unreachable") +
        tap(fwd.cancelCode, "Cancel all forwarding") +
        '<p class="muted">' + escapeHtml(fwd.landlineNote || "") + "</p></section>";
    }

    function escapeHtml(value) {
      return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    }

    function hoursToText(hours) {
      if (!hours) return "Mon-Fri 08:00-18:00";
      const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const days = (hours.days || []).slice().sort((a, b) => a - b);
      const label = days.length ? names[days[0]] + "-" + names[days[days.length - 1]] : "Mon-Fri";
      return label + " " + (hours.start || "08:00") + "-" + (hours.end || "18:00");
    }

    function addServiceRow(service) {
      const box = document.getElementById("servicesBox");
      const row = document.createElement("div");
      row.className = "service-row";
      row.innerHTML = '<input type="text" class="svc-name" placeholder="Service name" />' +
        '<input type="text" class="svc-price" placeholder="Price £" />' +
        '<input type="text" class="svc-duration" placeholder="Minutes" />' +
        '<button type="button" class="btn btn-danger svc-remove">Remove</button>';
      row.querySelector(".svc-name").value = service && service.name ? service.name : "";
      row.querySelector(".svc-price").value = service && service.fixedPriceGbp != null ? String(service.fixedPriceGbp) : (service && service.price != null ? String(service.price) : "");
      row.querySelector(".svc-duration").value = service && (service.durationMinutes || service.duration) ? String(service.durationMinutes || service.duration) : "60";
      row.querySelector(".svc-remove").addEventListener("click", () => row.remove());
      box.appendChild(row);
    }

    function fillServices(services) {
      const box = document.getElementById("servicesBox");
      box.innerHTML = "";
      (services && services.length ? services : [{ name: "", fixedPriceGbp: "", durationMinutes: 60 }]).forEach(addServiceRow);
    }

    function applyPreset(presetId) {
      const preset = state.presets.find((p) => p.id === presetId);
      if (!preset) return;
      document.getElementById("presetId").value = preset.id;
      document.querySelectorAll("#presetRow .preset-btn").forEach((btn) => btn.classList.toggle("active", btn.dataset.preset === preset.id));
      document.getElementById("openingHours").value = hoursToText(preset.openingHours);
      if (!document.getElementById("greeting").value) {
        document.getElementById("greeting").placeholder = preset.greeting.replace("{{companyName}}", document.getElementById("companyName").value || "the business");
      }
      fillServices(preset.services);
    }

    function setProductTier(tier) {
      const value = tier === "text_back" ? "text_back" : "ai_receptionist";
      document.getElementById("productTier").value = value;
      document.querySelectorAll("[data-product]").forEach((btn) => btn.classList.toggle("active", btn.dataset.product === value));
    }

    function openForm(client) {
      document.getElementById("clientFormCard").hidden = false;
      document.getElementById("formTitle").textContent = client ? "Edit client" : "Add New Client";
      document.getElementById("clientId").value = client ? client.id : "";
      setProductTier(client && client.productTier ? client.productTier : "ai_receptionist");
      document.getElementById("companyName").value = client ? client.config.companyName : "";
      document.getElementById("ownerName").value = client ? client.config.ownerName : "";
      document.getElementById("ownerPhone").value = client ? client.config.ownerMobile : "";
      document.getElementById("serviceArea").value = client ? (client.config.postcodeRouting.coreOutwardCodes || []).join(", ") : "";
      document.getElementById("openingHours").value = client ? hoursToText(client.config.businessHours) : "";
      document.getElementById("twilioNumber").value = client && client.twilioNumber ? client.twilioNumber : "";
      document.getElementById("greeting").value = client ? client.config.greetingTemplate : "";
      document.getElementById("monthlyFeeGbp").value = client && client.monthlyFeeGbp != null ? String(client.monthlyFeeGbp) : "149";
      document.getElementById("averageJobValueGbp").value = client && client.averageJobValueGbp != null ? String(client.averageJobValueGbp) : "";
      document.getElementById("spamGuardEnabled").checked = !client || client.spamGuardEnabled !== false;
      const extras = (client && client.config && client.config.extras) || {};
      document.getElementById("calendarProvider").value = (client && client.config.calendar && client.config.calendar.provider) || "mock";
      document.getElementById("jobSoftware").value = (client && client.config.fsm && client.config.fsm.provider) || "none";
      document.getElementById("jobWebhookUrl").value = extras.jobWebhookUrl || "";
      document.getElementById("whatsappSender").value = extras.whatsappSender || "";
      document.getElementById("stripePaymentLinkUrl").value = extras.stripePaymentLinkUrl || "";
      document.getElementById("reviewUrl").value = extras.reviewUrl || "";
      document.getElementById("transferNumber").value = extras.transferNumber || "";
      document.getElementById("allowedLanguages").value = (extras.allowedLanguages || ["en-GB"]).join(", ");
      document.getElementById("whatsappEnabled").checked = extras.whatsappEnabled === true;
      document.getElementById("recordingEnabled").checked = extras.recordingEnabled === true;
      document.getElementById("recordingConsentLine").value = extras.recordingConsentLine || "";
      document.getElementById("multilingualEnabled").checked = extras.multilingualEnabled === true;
      document.getElementById("afterHoursModeEnabled").checked = extras.afterHoursModeEnabled === true;
      document.getElementById("afterHoursMessage").value = extras.afterHoursMessage || "";
      document.getElementById("holidayDates").value = (extras.holidayDates || []).join("\\n");
      document.getElementById("missedCallTextBackEnabled").checked = extras.missedCallTextBackEnabled !== false;
      document.getElementById("voicemailEnabled").checked = extras.voicemailEnabled === true;
      document.getElementById("ringFirstEnabled").checked = extras.ringFirstEnabled === true;
      document.getElementById("liveCalendarWrites").checked = extras.liveCalendarWrites !== false;
      document.getElementById("ringFirstNumber").value = extras.ringFirstNumber || "";
      document.getElementById("ringFirstSeconds").value = extras.ringFirstSeconds != null ? String(extras.ringFirstSeconds) : "20";
      document.getElementById("ringTone").value = extras.ringTone || "uk";
      document.getElementById("humanHandoverEnabled").checked = extras.humanHandoverEnabled !== false;
      document.getElementById("handoverNumbers").value = (extras.handoverNumbers || []).join("\\n");
      document.getElementById("handoverTimeoutSeconds").value = extras.handoverTimeoutSeconds != null ? String(extras.handoverTimeoutSeconds) : "20";
      document.getElementById("afterHoursHandover").value = extras.afterHoursHandover || "message";
      document.getElementById("jobWebhookEnabled").checked = extras.jobWebhookEnabled === true;
      document.getElementById("faqKnowledge").value = extras.faqKnowledge || "";
      document.getElementById("customScript").value = extras.customScript || "";
      document.getElementById("qualificationQuestions").value = (extras.qualificationQuestions || []).join("\\n");
      document.getElementById("staffDiaries").value = (extras.staffDiaries || []).map((row) => [row.name, row.calendarId || "", row.transferNumber || ""].join(" | ")).join("\\n");
      document.getElementById("ownerEmail").value = extras.ownerEmail || "";
      document.getElementById("connectGoogleBtn").setAttribute("href", client ? "/oauth/google/start?clientId=" + encodeURIComponent(client.id) + (token ? "&token=" + encodeURIComponent(token) : "") : "#");
      document.getElementById("connectOutlookBtn").setAttribute("href", client ? "/oauth/microsoft/start?clientId=" + encodeURIComponent(client.id) + (token ? "&token=" + encodeURIComponent(token) : "") : "#");
      const blocked = client && Array.isArray(client.spamBlocklist) ? client.spamBlocklist : [];
      document.getElementById("spamBlocklistText").value = blocked.join("\\n");
      const blockedList = document.getElementById("blockedNumbersList");
      blockedList.innerHTML = blocked.length
        ? blocked.map((n) => "<li>" + escapeHtml(n) + ' <button type="button" class="btn" data-action="unblock-spam" data-id="' + escapeHtml(client.id) + '" data-phone="' + escapeHtml(n) + '">Unblock</button></li>').join("")
        : "<li class=\\"muted\\">No blocked numbers yet.</li>";
      document.getElementById("presetId").value = "";
      document.querySelectorAll("#presetRow .preset-btn").forEach((btn) => btn.classList.remove("active"));
      fillServices(client ? client.config.services : []);
      setStatus("formStatus", "");
      showTab("clients");
      document.getElementById("companyName").focus();
    }

    function readServices() {
      return Array.from(document.querySelectorAll("#servicesBox .service-row")).map((row) => ({
        name: row.querySelector(".svc-name").value,
        price: row.querySelector(".svc-price").value,
        duration: row.querySelector(".svc-duration").value,
      })).filter((s) => s.name.trim());
    }

    async function refreshClients() {
      const res = await fetch("/api/clients", { headers: authHeaders() });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not load clients");
      state.clients = json.clients || [];
      state.activeDemoClientId = json.activeDemoClientId || null;
      state.webhooks = json.webhooks || state.webhooks;
      state.goLive = json.goLive || [];
      state.invites = json.invites || [];
      renderClients();
    }

    async function refreshCallbacks() {
      const box = document.getElementById("callbackQueue");
      if (!box) return;
      try {
        const res = await fetch("/api/callbacks", { headers: authHeaders() });
        const json = await res.json();
        const rows = json.callbacks || [];
        box.innerHTML = rows.length
          ? "<ul>" + rows.map((item) => "<li><strong>" + escapeHtml(item.callerName || item.callerPhone) + "</strong> — " + escapeHtml(item.reason) + " (" + escapeHtml(item.status) + ")</li>").join("") + "</ul>"
          : "<p>No callbacks waiting.</p>";
      } catch {
        box.innerHTML = "<p>Could not load the callback queue.</p>";
      }
    }
    refreshCallbacks();

    const callSearch = document.getElementById("callSearch");
    if (callSearch) {
      callSearch.addEventListener("input", () => {
        const q = callSearch.value.toLowerCase();
        document.querySelectorAll("#tab-calls tbody tr").forEach((row) => {
          row.style.display = !q || row.textContent.toLowerCase().indexOf(q) >= 0 ? "" : "none";
        });
      });
    }

    document.getElementById("addClientBtn").addEventListener("click", () => openWizard(null));
    document.getElementById("cancelFormBtn").addEventListener("click", () => {
      document.getElementById("clientFormCard").hidden = true;
    });
    document.getElementById("addServiceBtn").addEventListener("click", () => addServiceRow({}));
    document.querySelectorAll("#presetRow .preset-btn").forEach((btn) => {
      btn.addEventListener("click", () => applyPreset(btn.dataset.preset));
    });
    document.querySelectorAll("[data-product]").forEach((btn) => {
      btn.addEventListener("click", () => setProductTier(btn.dataset.product));
    });

    document.getElementById("clientForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const id = document.getElementById("clientId").value;
      const payload = {
        companyName: document.getElementById("companyName").value,
        ownerName: document.getElementById("ownerName").value,
        ownerPhone: document.getElementById("ownerPhone").value,
        serviceArea: document.getElementById("serviceArea").value,
        postcodes: document.getElementById("serviceArea").value,
        openingHours: document.getElementById("openingHours").value,
        greeting: document.getElementById("greeting").value,
        twilioNumber: document.getElementById("twilioNumber").value,
        preset: document.getElementById("presetId").value || undefined,
        industry: document.getElementById("presetId").value || undefined,
        services: readServices(),
        productTier: document.getElementById("productTier").value,
        monthlyFeeGbp: document.getElementById("monthlyFeeGbp").value,
        averageJobValueGbp: document.getElementById("averageJobValueGbp").value,
        spamGuardEnabled: document.getElementById("spamGuardEnabled").checked,
        spamBlocklist: document.getElementById("spamBlocklistText").value,
        calendarProvider: document.getElementById("calendarProvider").value,
        jobSoftware: document.getElementById("jobSoftware").value,
        jobWebhookUrl: document.getElementById("jobWebhookUrl").value,
        whatsappEnabled: document.getElementById("whatsappEnabled").checked,
        whatsappSender: document.getElementById("whatsappSender").value,
        recordingEnabled: document.getElementById("recordingEnabled").checked,
        recordingConsentLine: document.getElementById("recordingConsentLine").value,
        multilingualEnabled: document.getElementById("multilingualEnabled").checked,
        allowedLanguages: document.getElementById("allowedLanguages").value,
        faqKnowledge: document.getElementById("faqKnowledge").value,
        afterHoursModeEnabled: document.getElementById("afterHoursModeEnabled").checked,
        afterHoursMessage: document.getElementById("afterHoursMessage").value,
        holidayDates: document.getElementById("holidayDates").value,
        stripePaymentLinkUrl: document.getElementById("stripePaymentLinkUrl").value,
        missedCallTextBackEnabled: document.getElementById("missedCallTextBackEnabled").checked,
        reviewUrl: document.getElementById("reviewUrl").value,
        jobWebhookEnabled: document.getElementById("jobWebhookEnabled").checked,
        customScript: document.getElementById("customScript").value,
        qualificationQuestions: document.getElementById("qualificationQuestions").value,
        staffDiaries: document.getElementById("staffDiaries").value,
        ownerEmail: document.getElementById("ownerEmail").value,
        transferNumber: document.getElementById("transferNumber").value,
        voicemailEnabled: document.getElementById("voicemailEnabled").checked,
        ringFirstEnabled: document.getElementById("ringFirstEnabled").checked,
        liveCalendarWrites: document.getElementById("liveCalendarWrites").checked,
        ringFirstNumber: document.getElementById("ringFirstNumber").value,
        ringFirstSeconds: document.getElementById("ringFirstSeconds").value,
        ringTone: document.getElementById("ringTone").value,
        humanHandoverEnabled: document.getElementById("humanHandoverEnabled").checked,
        handoverNumbers: document.getElementById("handoverNumbers").value,
        handoverTimeoutSeconds: document.getElementById("handoverTimeoutSeconds").value,
        afterHoursHandover: document.getElementById("afterHoursHandover").value,
      };
      setStatus("formStatus", "Saving...");
      const res = await fetch(id ? "/api/clients/" + encodeURIComponent(id) : "/api/clients", {
        method: id ? "PUT" : "POST",
        headers: authHeaders(),
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        setStatus("formStatus", json.error || "Could not save that client.", true);
        return;
      }
      document.getElementById("clientFormCard").hidden = true;
      await refreshClients();
      setStatus("pageStatus", "Saved " + json.client.config.companyName + ".");
    });

    document.body.addEventListener("click", async (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      if (btn.dataset.copy) {
        try {
          await navigator.clipboard.writeText(btn.dataset.copy);
          setStatus("pageStatus", btn.textContent && btn.textContent.indexOf("Summary") >= 0 ? "Copied owner summary." : "Copied webhook link.");
        } catch {
          setStatus("pageStatus", btn.dataset.copy);
        }
        return;
      }
      const action = btn.dataset.action;
      if (action === "block-spam") {
        const callSid = btn.dataset.callSid;
        const clientId = btn.dataset.clientId;
        const phone = btn.dataset.phone;
        const url = callSid
          ? "/api/calls/" + encodeURIComponent(callSid) + "/block-spam"
          : "/api/clients/" + encodeURIComponent(clientId || "") + "/block-spam";
        const res = await fetch(url, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ phone: phone }),
        });
        const json = await res.json();
        if (!res.ok) {
          setStatus("pageStatus", json.error || "Could not block that number.", true);
          return;
        }
        sessionStorage.setItem("dashboardStatus", "Blocked " + (phone || "that number") + " as spam.");
        window.location.reload();
        return;
      }
      if (action === "unblock-spam") {
        const res = await fetch("/api/clients/" + encodeURIComponent(btn.dataset.id || "") + "/unblock-spam", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ phone: btn.dataset.phone }),
        });
        const json = await res.json();
        if (!res.ok) {
          setStatus("pageStatus", json.error || "Could not unblock that number.", true);
          return;
        }
        await refreshClients();
        const client = state.clients.find((c) => c.id === btn.dataset.id);
        if (client) openForm(client);
        setStatus("pageStatus", "Unblocked " + btn.dataset.phone + ".");
        return;
      }
      const id = btn.dataset.id;
      if (!action || !id) return;
      if (action === "confirm-forwarding") {
        const res = await fetch("/api/clients/" + encodeURIComponent(id) + "/golive/forwarding", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ confirmed: true }),
        });
        const json = await res.json();
        if (!res.ok) {
          setStatus("pageStatus", json.error || "Could not save that step.", true);
          return;
        }
        await refreshClients();
        setStatus("pageStatus", "Forwarding marked as done.");
        return;
      }
      if (action === "send-setup") {
        const res = await fetch("/api/clients/" + encodeURIComponent(id) + "/send-setup-link", {
          method: "POST",
          headers: authHeaders(),
        });
        const json = await res.json();
        if (!res.ok) {
          setStatus("pageStatus", json.error || "Could not send the setup link.", true);
          return;
        }
        setStatus("pageStatus", "Setup link " + (json.smsDryRun ? "logged in dry-run" : "sent") + ": " + json.setupUrl);
        return;
      }
      if (action === "edit") {
        const client = state.clients.find((c) => c.id === id);
        if (client) openForm(client);
        return;
      }
      if (action === "resume-wizard") {
        const client = state.clients.find((c) => c.id === id);
        if (client) openWizard(client);
        return;
      }
      if (action === "show-golive") {
        const client = state.clients.find((c) => c.id === id);
        if (client) openWizard(client, 7);
        return;
      }
      if (action === "undo-golive") {
        const res = await fetch("/api/clients/" + encodeURIComponent(id) + "/undo-go-live", { method: "POST", headers: authHeaders() });
        const json = await res.json();
        if (!res.ok) {
          setStatus("pageStatus", json.error || "Could not undo go live.", true);
          return;
        }
        await refreshClients();
        setStatus("pageStatus", "That client is a draft again and will not take real calls.");
        return;
      }
      if (action === "invite-setup") {
        const res = await fetch("/api/onboard/invites", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ clientId: id }),
        });
        const json = await res.json();
        if (!res.ok) {
          setStatus("pageStatus", json.error || "Could not create that invite.", true);
          return;
        }
        setStatus("pageStatus", "Self-setup link: " + json.inviteUrl);
        return;
      }
      if (action === "set-demo") {
        const res = await fetch("/api/clients/" + encodeURIComponent(id) + "/set-demo", { method: "POST", headers: authHeaders() });
        const json = await res.json();
        if (!res.ok) {
          setStatus("pageStatus", json.error || "Could not switch the demo.", true);
          return;
        }
        await refreshClients();
        setStatus("pageStatus", "Demo number now answers as " + json.companyName + ". Ask them to call " + (boot.demoNumberDisplay || "07427 135 413") + ".");
        return;
      }
      if (action === "upgrade") {
        const res = await fetch("/api/clients/" + encodeURIComponent(id), {
          method: "PUT",
          headers: authHeaders(),
          body: JSON.stringify({ productTier: "ai_receptionist" }),
        });
        const json = await res.json();
        if (!res.ok) {
          setStatus("pageStatus", json.error || "Could not upgrade that client.", true);
          return;
        }
        await refreshClients();
        setStatus("pageStatus", json.client.config.companyName + " is now on Managed AI Receptionist.");
        return;
      }
      if (action === "review-request") {
        const callSid = btn.dataset.callSid;
        const res = await fetch("/api/calls/" + encodeURIComponent(callSid || "") + "/review-request", {
          method: "POST",
          headers: authHeaders(),
        });
        const json = await res.json();
        setStatus("pageStatus", res.ok ? "Review request sent" + (json.dryRun ? " (dry-run)." : ".") : json.error || "Could not send the review request.", !res.ok);
        return;
      }
      if (action === "delete") {
        if (!window.confirm("Delete this client? This cannot be undone.")) return;
        const res = await fetch("/api/clients/" + encodeURIComponent(id), { method: "DELETE", headers: authHeaders() });
        const json = await res.json();
        if (!res.ok) {
          setStatus("pageStatus", json.error || "Could not delete that client.", true);
          return;
        }
        await refreshClients();
        setStatus("pageStatus", "Client deleted.");
      }
    });

    const wizardDays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    let wizardStep = 1;
    let wizardSelectedDays = [1, 2, 3, 4, 5];
    let wizardPresetId = "";

    function setWizardStatus(message, isError) {
      setStatus("wizardStatus", message, isError);
    }

    function renderWizardDays() {
      const row = document.getElementById("wizardDayRow");
      if (!row) return;
      row.innerHTML = wizardDays.map((name, idx) =>
        '<button type="button" class="btn day-btn' + (wizardSelectedDays.indexOf(idx) >= 0 ? " active" : "") + '" data-wizard-day="' + idx + '">' + name + "</button>"
      ).join("");
    }

    function addWizardServiceRow(service) {
      const box = document.getElementById("wizardServicesBox");
      const row = document.createElement("div");
      row.className = "service-row";
      row.innerHTML = '<input type="text" class="wiz-svc-name" placeholder="Service name" />' +
        '<input type="text" class="wiz-svc-price" placeholder="Price £ (optional)" />' +
        '<input type="text" class="wiz-svc-note" placeholder="Note, e.g. free quote or from £60" />' +
        '<input type="text" class="wiz-svc-duration" placeholder="Minutes" />' +
        '<button type="button" class="btn btn-danger wiz-svc-remove">Remove</button>';
      row.querySelector(".wiz-svc-name").value = service && service.name ? service.name : "";
      row.querySelector(".wiz-svc-price").value = service && service.fixedPriceGbp != null ? String(service.fixedPriceGbp) : (service && service.price != null ? String(service.price) : "");
      row.querySelector(".wiz-svc-note").value = service && service.priceNote ? service.priceNote : "";
      row.querySelector(".wiz-svc-duration").value = service && (service.durationMinutes || service.duration) ? String(service.durationMinutes || service.duration) : "60";
      row.querySelector(".wiz-svc-remove").addEventListener("click", () => row.remove());
      box.appendChild(row);
    }

    function readWizardServices() {
      return Array.from(document.querySelectorAll("#wizardServicesBox .service-row")).map((row) => ({
        name: row.querySelector(".wiz-svc-name").value,
        price: row.querySelector(".wiz-svc-price").value,
        priceNote: row.querySelector(".wiz-svc-note").value,
        duration: row.querySelector(".wiz-svc-duration").value,
      })).filter((row) => row.name.trim());
    }

    function applyWizardPreset(presetId) {
      const preset = state.presets.find((p) => p.id === presetId);
      if (!preset) return;
      wizardPresetId = preset.id;
      document.querySelectorAll("#wizardPresetRow .preset-btn").forEach((btn) => btn.classList.toggle("active", btn.dataset.preset === preset.id));
      wizardSelectedDays = (preset.openingHours && preset.openingHours.days) || [1, 2, 3, 4, 5];
      document.getElementById("wizardHoursStart").value = (preset.openingHours && preset.openingHours.start) || "09:00";
      document.getElementById("wizardHoursEnd").value = (preset.openingHours && preset.openingHours.end) || "17:30";
      renderWizardDays();
      document.getElementById("wizardServicesBox").innerHTML = "";
      (preset.services || []).forEach(addWizardServiceRow);
      const name = document.getElementById("wizardCompanyName").value || "the business";
      document.getElementById("wizardGreeting").value = (preset.greeting || "").replace("{{companyName}}", name);
    }

    function wizardPayload() {
      return {
        clientId: document.getElementById("wizardClientId").value || undefined,
        companyName: document.getElementById("wizardCompanyName").value,
        preset: wizardPresetId,
        openingHours: wizardOpeningHours(),
        services: readWizardServices(),
        ownerMobile: document.getElementById("wizardOwnerMobile").value,
        transferNumber: document.getElementById("wizardTransferNumber").value,
        ownerEmail: document.getElementById("wizardOwnerEmail").value,
        ringFirstSeconds: document.getElementById("wizardRingFirstSeconds").value,
        ringFirstEnabled: document.getElementById("wizardRingFirstEnabled").checked,
        greeting: document.getElementById("wizardGreeting").value,
      };
    }

    function wizardOpeningHours() {
      const start = document.getElementById("wizardHoursStart").value;
      const end = document.getElementById("wizardHoursEnd").value;
      const windows = wizardSelectedDays.map((day) => {
        if (day === 6 && document.getElementById("wizardSatDifferent").checked) {
          return { day: day, start: document.getElementById("wizardSatStart").value, end: document.getElementById("wizardSatEnd").value };
        }
        return { day: day, start: start, end: end };
      });
      return { days: wizardSelectedDays, start: start, end: end, windows: windows };
    }

    function fillWizardReview() {
      const data = wizardPayload();
      document.getElementById("wizardReview").innerHTML =
        "<p><strong>" + escapeHtml(data.companyName || "New client") + "</strong></p>" +
        "<p>Hours: " + escapeHtml(data.openingHours.start) + "–" + escapeHtml(data.openingHours.end) + "</p>" +
        "<p>Mobile: " + escapeHtml(data.ownerMobile || "not set") + "</p>" +
        "<p>Transfer: " + escapeHtml(data.transferNumber || data.ownerMobile || "not set") + "</p>" +
        "<p>Greeting: " + escapeHtml(data.greeting || "") + "</p>";
    }

    function renderWizardGoLive(json) {
      const fwd = json.forwarding || {};
      const tap = (code, label) => code ? '<div class="forward-row"><div><strong>' + escapeHtml(label) + '</strong><br><code>' + escapeHtml(code) + '</code></div><div class="btn-row"><a class="btn btn-primary" href="tel:' + encodeURIComponent(code) + '">Tap to dial</a><button type="button" class="btn btn-copy" data-copy="' + escapeHtml(code) + '">Copy</button></div></div>' : "";
      if (json.needsOwnNumber || fwd.needsOwnNumber) {
        document.getElementById("wizardGoLiveBox").innerHTML = "<p>" + escapeHtml(fwd.message || "This client needs its own UK Twilio number before forwarding codes can be shown.") + "</p><p>" + escapeHtml((json.testCall && json.testCall.instructions) || "") + "</p>";
        return;
      }
      document.getElementById("wizardGoLiveBox").innerHTML =
        tap(fwd.noAnswerCode, "Forward when there is no answer") +
        tap(fwd.busyCode, "Forward when the line is busy") +
        tap(fwd.unreachableCode, "Forward when the phone is unreachable") +
        tap(fwd.cancelCode, "Cancel all forwarding") +
        "<p>" + escapeHtml((json.testCall && json.testCall.instructions) || "") + "</p>" +
        (json.setupLinkUrl ? '<p class="muted">Setup link: ' + escapeHtml(json.setupLinkUrl) + "</p>" : "");
    }

    function showWizardStep(step) {
      wizardStep = step;
      document.querySelectorAll(".wizard-step").forEach((panel) => panel.classList.toggle("active", Number(panel.dataset.wizardStep) === wizardStep));
      document.getElementById("wizardStepLabel").textContent = wizardStep <= 6 ? ("Step " + wizardStep + " of 6") : "Go live";
      document.getElementById("wizardBackBtn").hidden = wizardStep === 1 || wizardStep === 7;
      document.getElementById("wizardNextBtn").hidden = wizardStep === 7;
      document.getElementById("wizardNextBtn").textContent = wizardStep === 6 ? "Save draft" : "Next";
      if (wizardStep === 6) fillWizardReview();
    }

    function openWizard(client, step) {
      document.getElementById("wizardCard").hidden = false;
      document.getElementById("clientFormCard").hidden = true;
      document.getElementById("wizardTitle").textContent = client ? "Resume setup" : "New client";
      document.getElementById("wizardClientId").value = client ? client.id : "";
      document.getElementById("wizardCompanyName").value = client ? client.config.companyName : "";
      document.getElementById("wizardOwnerMobile").value = client && client.config.ownerMobile !== "+447700900000" ? client.config.ownerMobile : "";
      document.getElementById("wizardTransferNumber").value = (client && client.config.extras && client.config.extras.transferNumber) || "";
      document.getElementById("wizardOwnerEmail").value = (client && client.config.extras && client.config.extras.ownerEmail) || "";
      document.getElementById("wizardRingFirstSeconds").value = (client && client.config.extras && client.config.extras.ringFirstSeconds) || 20;
      document.getElementById("wizardRingFirstEnabled").checked = Boolean(client && client.config.extras && client.config.extras.ringFirstEnabled === true);
      document.getElementById("wizardGreeting").value = client ? client.config.greetingTemplate : "";
      wizardPresetId = "";
      document.querySelectorAll("#wizardPresetRow .preset-btn").forEach((btn) => btn.classList.remove("active"));
      if (client && client.config.businessHours) {
        wizardSelectedDays = client.config.businessHours.days || [1, 2, 3, 4, 5];
        document.getElementById("wizardHoursStart").value = client.config.businessHours.start || "09:00";
        document.getElementById("wizardHoursEnd").value = client.config.businessHours.end || "17:30";
      } else {
        wizardSelectedDays = [1, 2, 3, 4, 5];
      }
      renderWizardDays();
      document.getElementById("wizardServicesBox").innerHTML = "";
      ((client && client.config.services) || [{}]).forEach(addWizardServiceRow);
      setWizardStatus("");
      showTab("clients");
      showWizardStep(step || 1);
      if (step === 7 && client) {
        fetch("/api/onboard/" + encodeURIComponent(client.id), { headers: authHeaders() })
          .then((res) => res.json())
          .then((json) => renderWizardGoLive(json));
      }
    }

    document.getElementById("wizardPresetRow").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-preset]");
      if (btn) applyWizardPreset(btn.dataset.preset);
    });
    document.getElementById("wizardDayRow").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-wizard-day]");
      if (!btn) return;
      const day = Number(btn.dataset.wizardDay);
      wizardSelectedDays = wizardSelectedDays.indexOf(day) >= 0 ? wizardSelectedDays.filter((d) => d !== day) : wizardSelectedDays.concat([day]).sort();
      renderWizardDays();
    });
    document.getElementById("wizardHoursWeekdays").addEventListener("click", () => { wizardSelectedDays = [1, 2, 3, 4, 5]; renderWizardDays(); });
    document.getElementById("wizardHoursSat").addEventListener("click", () => { wizardSelectedDays = [1, 2, 3, 4, 5, 6]; renderWizardDays(); });
    document.getElementById("wizardHoursAll").addEventListener("click", () => { wizardSelectedDays = [0, 1, 2, 3, 4, 5, 6]; renderWizardDays(); });
    document.getElementById("wizardSatDifferent").addEventListener("change", () => {
      document.getElementById("wizardSatHours").hidden = !document.getElementById("wizardSatDifferent").checked;
    });
    document.getElementById("wizardAddServiceBtn").addEventListener("click", () => addWizardServiceRow({}));
    document.getElementById("wizardCancelBtn").addEventListener("click", () => {
      document.getElementById("wizardCard").hidden = true;
    });
    document.getElementById("wizardBackBtn").addEventListener("click", () => showWizardStep(Math.max(1, wizardStep - 1)));
    document.getElementById("wizardNextBtn").addEventListener("click", async () => {
      const payload = wizardPayload();
      const res = await fetch("/api/onboard", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        setWizardStatus(json.error || "Please check those details.", true);
        return;
      }
      document.getElementById("wizardClientId").value = json.clientId;
      if (wizardStep < 6) {
        showWizardStep(wizardStep + 1);
        setWizardStatus("");
        return;
      }
      if (!json.complete) {
        setWizardStatus((json.missing && json.missing[0] && json.missing[0].question) || "Please finish the missing details.", true);
        return;
      }
      await refreshClients();
      renderWizardGoLive(json);
      showWizardStep(7);
      setWizardStatus("Saved as a draft. Press Go live only when you are ready.");
    });
    document.getElementById("wizardGoLiveBtn").addEventListener("click", async () => {
      const id = document.getElementById("wizardClientId").value;
      const client = state.clients.find((c) => c.id === id);
      const allowNoNumber = !(client && client.twilioNumber);
      if (allowNoNumber && !window.confirm("This client has no dedicated UK Twilio number. Go live on the shared demo line?")) return;
      const res = await fetch("/api/clients/" + encodeURIComponent(id) + "/go-live", { method: "POST", headers: authHeaders(), body: JSON.stringify({ allowNoNumber: allowNoNumber }) });
      const json = await res.json();
      if (!res.ok) {
        setWizardStatus(json.error || "Could not go live.", true);
        return;
      }
      await refreshClients();
      setWizardStatus("This client is now live.");
    });
    document.getElementById("wizardTextOwnerBtn").addEventListener("click", async () => {
      const id = document.getElementById("wizardClientId").value;
      const res = await fetch("/api/clients/" + encodeURIComponent(id) + "/send-setup-link", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ channel: "sms" }),
      });
      const json = await res.json();
      setWizardStatus(res.ok ? ("Setup link " + (json.smsDryRun ? "logged in dry-run" : "sent") + ": " + json.setupUrl) : (json.error || "Could not text the setup link."), !res.ok);
    });
    document.getElementById("wizardEmailOwnerBtn").addEventListener("click", async () => {
      const id = document.getElementById("wizardClientId").value;
      const res = await fetch("/api/clients/" + encodeURIComponent(id) + "/send-setup-link", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ channel: "email" }),
      });
      const json = await res.json();
      setWizardStatus(res.ok ? ("Setup link emailed: " + json.setupUrl) : (json.error || "Could not email the setup link."), !res.ok);
    });
    document.getElementById("inviteClientBtn").addEventListener("click", async () => {
      const res = await fetch("/api/onboard/invites", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({}),
      });
      const json = await res.json();
      if (!res.ok) {
        setStatus("pageStatus", json.error || "Could not create that invite.", true);
        return;
      }
      await refreshClients();
      setStatus("pageStatus", "Self-setup link: " + json.inviteUrl);
    });
  </script>
</body>
</html>`;
}
