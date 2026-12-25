import { renderTemplate } from "../config/loader.js";
import type { CallOperatingMode, ResolvedConfig } from "../types/index.js";

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Builds the upfront greeting with UK GDPR + AI + recording disclosure.
 * Kept short (~18-22 words) so it completes in under 6 seconds.
 */
export function buildGreetingText(config: ResolvedConfig, returningCallerName?: string): string {
  const baseGreeting = renderTemplate(config.greetingTemplate, {
    companyName: config.companyName,
    ownerName: config.ownerName,
  });
  if (returningCallerName) {
    return `Hi ${returningCallerName}, you're through to ${config.companyName}'s AI receptionist, and this call is recorded. How can I help today?`;
  }
  return baseGreeting;
}

/**
 * Speech-recognition hints for UK HVAC calls and postcodes. Fast-spoken UK
 * postcodes (e.g. "TQ1 4AE") were being misheard on live calls, so we bias the
 * recogniser towards common outward codes, NATO phonetics and HVAC vocabulary.
 */
export const UK_HVAC_POSTCODE_HINTS: string[] = [
  "TQ1",
  "TQ2",
  "TQ3",
  "TQ4",
  "TQ5",
  "EX1",
  "EX2",
  "PL1",
  "boiler service",
  "annual boiler service",
  "boiler breakdown",
  "radiator",
  "landlord CP12",
  "gas safety",
  "thermostat",
  "postcode",
  "Tango",
  "Quebec",
  "Alpha",
  "Bravo",
  "Charlie",
  "Delta",
  "Echo",
];

export function buildConversationRelayHints(config: ResolvedConfig): string {
  const routing = config.postcodeRouting;
  const configuredPrefixes = routing
    ? [
        ...(routing.coreOutwardCodes ?? []),
        ...(routing.extendedZones ?? []).flatMap((z) => z.outwardCodes ?? []),
      ]
    : [];
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const hint of [
    ...config.mergedPronunciationHints,
    ...UK_HVAC_POSTCODE_HINTS,
    ...configuredPrefixes,
  ]) {
    const clean = String(hint ?? "").replace(/,/g, " ").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(clean);
  }
  return merged.join(", ");
}

export function buildConversationRelayTwiml(
  config: ResolvedConfig,
  opts: { wsUrl: string; returningCallerName?: string; clientId?: string }
): string {
  const greeting = buildGreetingText(config, opts.returningCallerName);
  const hints = buildConversationRelayHints(config);
  const failoverUrl = `${config.publicBaseUrl}/twilio/voice/failover`;
  const effectiveVoiceId =
    process.env.ELEVENLABS_VOICE_ID?.trim() ||
    config.voice.elevenLabsVoiceId?.trim() ||
    config.voice.voiceId;

  const relayOpen = `    <ConversationRelay url="${escapeXml(opts.wsUrl)}" ttsProvider="${escapeXml(config.voice.ttsProvider)}" voice="${escapeXml(effectiveVoiceId)}" language="${escapeXml(config.voice.language)}" transcriptionProvider="${escapeXml(config.voice.transcriptionProvider)}" speechModel="${escapeXml(config.voice.speechModel)}" hints="${escapeXml(hints)}" welcomeGreeting="${escapeXml(greeting)}" dtmfDetection="true" interruptible="true"`;
  const relayBlock = opts.clientId
    ? [
        `${relayOpen}>`,
        `      <Parameter name="clientId" value="${escapeXml(opts.clientId)}" />`,
        "    </ConversationRelay>",
      ]
    : [`${relayOpen} />`];

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Connect action="${escapeXml(failoverUrl)}">`,
    ...relayBlock,
    "  </Connect>",
    "</Response>",
  ].join("\n");
}

/**
 * Business-hours Overflow Mode:
 * Rings owner's mobile for N seconds with press-1 call screening so personal voicemail
 * cannot hijack the call. On timeout/no-answer/voicemail, action routes to AI Receptionist.
 */
export function buildOverflowScreenTwiml(config: ResolvedConfig): string {
  const screenUrl = `${config.publicBaseUrl}/twilio/voice/screen`;
  const overflowActionUrl = `${config.publicBaseUrl}/twilio/voice/overflow-fallback`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Dial timeout="${config.overflowRingSeconds}" action="${escapeXml(overflowActionUrl)}">`,
    `    <Number url="${escapeXml(screenUrl)}">${escapeXml(config.ownerMobile)}</Number>`,
    "  </Dial>",
    "</Response>",
  ].join("\n");
}

export function buildPressOneWhisperTwiml(config: ResolvedConfig): string {
  const resultUrl = `${config.publicBaseUrl}/twilio/voice/screen-result`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Gather numDigits="1" timeout="5" action="${escapeXml(resultUrl)}">`,
    `    <Say language="en-GB">Incoming call for ${escapeXml(config.companyName)}. Press 1 to accept.</Say>`,
    "  </Gather>",
    "  <Hangup/>",
    "</Response>",
  ].join("\n");
}

export function buildPressOneResultTwiml(digits: string | undefined): string {
  if (digits === "1") {
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<Response>",
      '  <Say language="en-GB">Connecting you now.</Say>',
      "</Response>",
    ].join("\n");
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    "  <Hangup/>",
    "</Response>",
  ].join("\n");
}

export function buildWarmTransferWhisperTwiml(params: {
  companyName: string;
  callerName: string;
  postcode?: string;
  summary: string;
  decisionUrl: string;
}): string {
  const area = params.postcode ? ` in ${params.postcode}` : "";
  const whisper = `Urgent call for ${params.companyName} from ${params.callerName}${area}. ${params.summary}. Press 1 to accept, or press 2 to let the AI take a priority callback.`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Gather numDigits="1" timeout="8" action="${escapeXml(params.decisionUrl)}">`,
    `    <Say language="en-GB">${escapeXml(whisper)}</Say>`,
    "  </Gather>",
    "  <Hangup/>",
    "</Response>",
  ].join("\n");
}

export function buildWarmTransferDecisionTwiml(
  digits: string | undefined,
  opts: { conferenceName?: string } = {}
): string {
  if (digits === "1") {
    const lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<Response>",
      '  <Say language="en-GB">Bridging your caller now.</Say>',
    ];
    if (opts.conferenceName) {
      lines.push(
        `  <Dial><Conference startConferenceOnEnter="true" endConferenceOnExit="true">${escapeXml(opts.conferenceName)}</Conference></Dial>`
      );
    }
    lines.push("</Response>");
    return lines.join("\n");
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    '  <Say language="en-GB">No problem, I have logged a priority callback and texted you the caller details so you can ring them straight back.</Say>',
    "  <Hangup/>",
    "</Response>",
  ].join("\n");
}

export function buildColdTransferTwiml(targetNumber: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Dial>${escapeXml(targetNumber)}</Dial>`,
    "</Response>",
  ].join("\n");
}

export function buildSpamBlockedTwiml(companyName: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Say language="en-GB">Thanks for calling ${escapeXml(companyName)}. We are not able to take this call. Goodbye.</Say>`,
    "  <Hangup/>",
    "</Response>",
  ].join("\n");
}

export function buildFailoverVoiceTwiml(config: ResolvedConfig): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Say language="en-GB">Sorry we couldn't connect you right now at ${escapeXml(config.companyName)}. We have just sent you a text message so you can reply with your details and ${escapeXml(config.ownerName)} will get straight back to you.</Say>`,
    "  <Hangup/>",
    "</Response>",
  ].join("\n");
}

export function buildIncomingRouteTwiml(params: {
  config: ResolvedConfig;
  mode: CallOperatingMode;
  isVip: boolean;
  wsUrl: string;
  returningCallerName?: string;
  clientId?: string;
}): string {
  if (params.mode === "failover_only") {
    return buildFailoverVoiceTwiml(params.config);
  }
  if (params.isVip) {
    return buildColdTransferTwiml(params.config.ownerMobile);
  }
  if (params.mode === "overflow") {
    return buildOverflowScreenTwiml(params.config);
  }
  return buildConversationRelayTwiml(params.config, {
    wsUrl: params.wsUrl,
    returningCallerName: params.returningCallerName,
    clientId: params.clientId,
  });
}
