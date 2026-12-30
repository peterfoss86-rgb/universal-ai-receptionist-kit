import type { CallRecord, ClientProfile } from "../types/index.js";

export interface GoLiveStep {
  id: string;
  label: string;
  done: boolean;
  optional?: boolean;
  detail: string;
}

export interface ForwardingGuide {
  twilioNumber: string;
  displayNumber: string;
  noAnswerCode: string;
  busyCode: string;
  unreachableCode: string;
  cancelCode: string;
  seconds: number;
  landlineNote: string;
  needsOwnNumber?: boolean;
  message?: string;
}

export function emptyForwardingGuide(seconds = 20): ForwardingGuide {
  return {
    twilioNumber: "",
    displayNumber: "",
    noAnswerCode: "",
    busyCode: "",
    unreachableCode: "",
    cancelCode: "",
    seconds,
    landlineNote:
      "Landlines and VoIP providers set call forwarding in their own portal or app, not with these phone codes.",
    needsOwnNumber: true,
    message: "This client needs its own UK Twilio number before forwarding codes can be shown.",
  };
}

function digitsForGsm(e164: string): string {
  return e164.replace(/[^\d+]/g, "");
}

export function buildForwardingGuide(twilioNumber: string, seconds = 20): ForwardingGuide {
  const number = digitsForGsm(twilioNumber);
  return {
    twilioNumber,
    displayNumber: twilioNumber,
    noAnswerCode: `**61*${number}**${seconds}#`,
    busyCode: `**67*${number}#`,
    unreachableCode: `**62*${number}#`,
    cancelCode: "##002#",
    seconds,
    landlineNote:
      "Landlines and VoIP providers set call forwarding in their own portal or app, not with these phone codes.",
  };
}

export function buildGoLiveChecklist(params: {
  client: ClientProfile;
  calls: CallRecord[];
  calendarConnected?: boolean;
}): GoLiveStep[] {
  const { client, calls } = params;
  const profileDone = Boolean(
    client.config.companyName && client.config.ownerMobile && (client.config.services?.length ?? 0) > 0
  );
  const numberAssigned = Boolean(client.twilioNumber);
  const testCallPassed = calls.some(
    (call) => call.clientId === client.id && call.category !== "Spam" && call.category !== "spam_blocked"
  );
  const extras = client.config.extras ?? {};
  const optionalBits = [
    params.calendarConnected ? "calendar connected" : null,
    extras.whatsappEnabled ? "WhatsApp on" : null,
    extras.jobWebhookEnabled ? "job webhook on" : null,
  ].filter(Boolean);

  return [
    {
      id: "profile",
      label: "Business profile done",
      done: profileDone,
      detail: profileDone ? "Name, owner mobile and services are saved." : "Add the business name, owner mobile and at least one service.",
    },
    {
      id: "number",
      label: "Twilio number assigned",
      done: numberAssigned,
      detail: numberAssigned
        ? `This client answers on ${client.twilioNumber}.`
        : "Add the client's own UK Twilio number when they are ready to go live.",
    },
    {
      id: "forwarding",
      label: "Call forwarding set",
      done: client.goLive?.forwardingConfirmed === true,
      detail: "Forward unanswered, busy and unreachable calls to the Twilio number, then tick this step.",
    },
    {
      id: "test_call",
      label: "Test call passed",
      done: testCallPassed,
      detail: testCallPassed
        ? "A real call for this client is already in the call log."
        : "Place one test call and check the booking or message appears here.",
    },
    {
      id: "connections",
      label: "Optional connections",
      done: optionalBits.length > 0,
      optional: true,
      detail: optionalBits.length > 0 ? optionalBits.join(", ") : "Calendar, WhatsApp and job software can stay off.",
    },
  ];
}

export function renderGoLiveHtml(params: {
  client: ClientProfile;
  steps: GoLiveStep[];
  guide: ForwardingGuide;
  setupUrl?: string;
}): string {
  const ticks = params.steps
    .map((step) => {
      const mark = step.done ? "✓" : "○";
      return `<li class="golive-step ${step.done ? "done" : ""}"><strong>${mark} ${step.label}</strong>${step.optional ? " <span class=\"muted\">(optional)</span>" : ""}<br><span class="muted">${step.detail}</span></li>`;
    })
    .join("");

  const tap = (code: string, label: string) =>
    `<div class="forward-row"><div><strong>${label}</strong><br><code>${code}</code></div><div class="btn-row"><a class="btn btn-primary" href="tel:${encodeURIComponent(code)}">Tap to dial</a><button type="button" class="btn btn-copy" data-copy="${code}">Copy</button></div></div>`;

  return `<section class="golive-card">
    <h3>Go live checklist</h3>
    <ol class="golive-list">${ticks}</ol>
    <h4>UK call forwarding</h4>
    <p>On the client's Android phone, open the dialler and use these codes. The Twilio number is already filled in: <strong>${params.guide.displayNumber}</strong>.</p>
    ${tap(params.guide.noAnswerCode, `Forward when there is no answer after ${params.guide.seconds} seconds`)}
    ${tap(params.guide.busyCode, "Forward when the line is busy")}
    ${tap(params.guide.unreachableCode, "Forward when the phone is unreachable")}
    ${tap(params.guide.cancelCode, "Cancel all forwarding")}
    <p class="muted">${params.guide.landlineNote}</p>
    ${params.setupUrl ? `<p class="muted">Setup link: ${params.setupUrl}</p>` : ""}
  </section>`;
}
