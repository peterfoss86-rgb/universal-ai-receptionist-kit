import { renderTemplate } from "../config/loader.js";
import { timeOfDayGreeting } from "../clients/timeOfDay.js";
import { clientExtras, conversationPatience, DEFAULT_AFTER_HOURS_MESSAGE, DEFAULT_RECORDING_CONSENT, recordingEnabled, transferTargetNumber, ringFirstTarget, ringToneFor } from "../clients/extras.js";

function conversationSpeechSettings(config: ResolvedConfig) {
  return conversationPatience(config);
}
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
function personaliseGreeting(greeting: string, callerName: string, companyName: string): string {
  const name = callerName.trim();
  if (!name) return greeting;
  if (new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(greeting)) {
    return greeting;
  }
  const company = companyName.trim();
  const opening = company && !greeting.toLowerCase().includes(company.toLowerCase())
    ? `${company}. ${greeting}`
    : greeting;
  return `${opening} Hi ${name}, good to hear from you again.`;
}

export function buildGreetingText(
  config: ResolvedConfig,
  returningCallerName?: string,
  now: Date = new Date()
): string {
  const baseGreeting = renderTemplate(config.greetingTemplate, {
    companyName: config.companyName,
    ownerName: config.ownerName,
    timeOfDayGreeting: timeOfDayGreeting(now, config.timezone || "Europe/London"),
  });
  const greeting = returningCallerName
    ? personaliseGreeting(baseGreeting, returningCallerName, config.companyName)
    : baseGreeting;
  return applyRecordingNotice(config, greeting);
}

/**
 * Recording notice / consent handling.
 * - Recording ON: the caller always hears that the call is recorded, plus a line
 *   telling them they can opt out.
 * - Recording OFF: the greeting is left exactly as configured.
 */
export function applyRecordingNotice(config: ResolvedConfig, greeting: string): string {
  if (recordingEnabled(config)) {
    const consent = clientExtras(config).recordingConsentLine?.trim() || DEFAULT_RECORDING_CONSENT;
    let text = greeting;
    if (!/record/i.test(text)) {
      text = `${text} This call is recorded.`;
    }
    if (!text.includes(consent) && !/rather not be recorded/i.test(text)) {
      text = `${text} ${consent}`;
    }
    return text;
  }
  // Recording is off, so keep the greeting exactly as configured (existing behaviour).
  return greeting;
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
  opts: {
    wsUrl: string;
    returningCallerName?: string;
    clientId?: string;
    afterHours?: boolean;
    holiday?: boolean;
    now?: Date;
  }
): string {
  const extras = clientExtras(config);
  const greeting = opts.afterHours || opts.holiday
    ? applyRecordingNotice(config, extras.afterHoursMessage?.trim() || DEFAULT_AFTER_HOURS_MESSAGE)
    : buildGreetingText(config, opts.returningCallerName, opts.now);
  const hints = buildConversationRelayHints(config);
  const failoverUrl = `${config.publicBaseUrl}/twilio/voice/failover`;
  const effectiveVoiceId =
    process.env.ELEVENLABS_VOICE_ID?.trim() ||
    config.voice.elevenLabsVoiceId?.trim() ||
    config.voice.voiceId;

  const speech = conversationSpeechSettings(config);
  const relayOpen = `    <ConversationRelay url="${escapeXml(opts.wsUrl)}" ttsProvider="${escapeXml(config.voice.ttsProvider)}" voice="${escapeXml(effectiveVoiceId)}" language="${escapeXml(config.voice.language)}" transcriptionProvider="${escapeXml(config.voice.transcriptionProvider)}" speechModel="${escapeXml(config.voice.speechModel)}" hints="${escapeXml(hints)}" welcomeGreeting="${escapeXml(greeting)}" dtmfDetection="true" interruptible="${speech.interruptible}" interruptSensitivity="${speech.interruptSensitivity}" speechTimeout="${speech.speechTimeoutMs}" partialPrompts="true" reportInputDuringAgentSpeech="speech" events="speaker-events tokens-played" applicationReconnect="true"`
  const relayBlock = opts.clientId
    ? [
        `${relayOpen}>`,
        `      <Parameter name="clientId" value="${escapeXml(opts.clientId)}" />`,
        "    </ConversationRelay>",
      ]
    : [`${relayOpen} />`];

  const recordingBlock = recordingEnabled(config)
    ? [
        "  <Start>",
        `    <Recording recordingStatusCallback="${escapeXml(config.publicBaseUrl)}/twilio/voice/recording" recordingStatusCallbackEvent="completed" />`,
        "  </Start>",
      ]
    : [];

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    ...recordingBlock,
    `  <Connect action="${escapeXml(failoverUrl)}">`,
    ...relayBlock,
    "  </Connect>",
    "</Response>",
  ].join("\n");
}

export function buildVoicemailTwiml(config: ResolvedConfig): string {
  const action = `${config.publicBaseUrl}/twilio/voice/voicemail`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Say language="en-GB">Sorry we missed you at ${escapeXml(config.companyName)}. Please leave a short message after the tone.</Say>`,
    `  <Record maxLength="120" playBeep="true" action="${escapeXml(action)}" recordingStatusCallback="${escapeXml(config.publicBaseUrl)}/twilio/voice/recording" />`,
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
    `  <Dial timeout="${config.overflowRingSeconds}" action="${escapeXml(overflowActionUrl)}" ringTone="${escapeXml(ringToneFor(config))}">`,
    `    <Number url="${escapeXml(screenUrl)}">${escapeXml(transferTargetNumber(config) ?? config.ownerMobile)}</Number>`,
    "  </Dial>",
    "</Response>",
  ].join("\n");
}

/**
 * Per-client "Ring the business first" mode (off by default).
 * Dials the owner/staff phone for ringFirstSeconds (default 20). The called phone hears a
 * press-1 whisper, so a voicemail pickup never presses 1 and counts as no answer.
 * answerOnBridge keeps the caller hearing ringing until a person accepts.
 * No answer, busy, declined or voicemail -> action falls through to the AI receptionist.
 */
export function buildRingFirstTwiml(config: ResolvedConfig): string | undefined {
  const target = ringFirstTarget(config);
  if (!target) return undefined;
  const screenUrl = `${config.publicBaseUrl}/twilio/voice/screen`;
  const actionUrl = `${config.publicBaseUrl}/twilio/voice/ring-first-fallback`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Dial timeout="${target.seconds}" action="${escapeXml(actionUrl)}" method="POST" answerOnBridge="true" ringTone="${escapeXml(ringToneFor(config))}">`,
    `    <Number url="${escapeXml(screenUrl)}">${escapeXml(target.number)}</Number>`,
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
  opts: { conferenceName?: string; ringTone?: string } = {}
): string {
  if (digits === "1") {
    const lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<Response>",
      '  <Say language="en-GB">Bridging your caller now.</Say>',
    ];
    if (opts.conferenceName) {
      lines.push(
        `  <Dial ringTone="${escapeXml(opts.ringTone ?? "uk")}"><Conference startConferenceOnEnter="true" endConferenceOnExit="true">${escapeXml(opts.conferenceName)}</Conference></Dial>`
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

export function buildColdTransferTwiml(targetNumber: string, ringTone = "uk"): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Dial ringTone="${escapeXml(ringTone)}">${escapeXml(targetNumber)}</Dial>`,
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
  holiday?: boolean;
  ringFirst?: boolean;
  now?: Date;
}): string {
  if (params.mode === "failover_only") {
    return buildFailoverVoiceTwiml(params.config);
  }
  if (params.ringFirst === true) {
    const ringFirst = buildRingFirstTwiml(params.config);
    if (ringFirst) return ringFirst;
  }
  const vipTarget = params.isVip ? transferTargetNumber(params.config) : undefined;
  if (params.isVip && vipTarget) {
    return buildColdTransferTwiml(vipTarget, ringToneFor(params.config));
  }
  if (params.mode === "overflow") {
    return buildOverflowScreenTwiml(params.config);
  }
  const extras = clientExtras(params.config);
  const afterHours =
    (extras.afterHoursModeEnabled === true && params.mode === "out_of_hours") ||
    (params.holiday === true && extras.afterHoursModeEnabled !== false);
  return buildConversationRelayTwiml(params.config, {
    wsUrl: params.wsUrl,
    returningCallerName: params.returningCallerName,
    clientId: params.clientId,
    afterHours,
    holiday: params.holiday,
    now: params.now,
  });
}

/**
 * Smart human handover: dials one human number from the live call.
 * The human hears a short whisper (caller name, issue, postcode) and must press 1,
 * so a voicemail pickup never swallows the call. No answer / busy / declined ->
 * action tries the next number, then returns the caller to the AI.
 */
export function buildHandoverDialTwiml(
  config: ResolvedConfig,
  params: { callSid: string; number: string; index: number; timeoutSeconds: number }
): string {
  const base = config.publicBaseUrl;
  const whisper = `${base}/twilio/voice/handover-whisper?callSid=${encodeURIComponent(params.callSid)}`;
  const action = `${base}/twilio/voice/handover-result?callSid=${encodeURIComponent(params.callSid)}&index=${params.index}`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Dial timeout="${params.timeoutSeconds}" action="${escapeXml(action)}" method="POST" answerOnBridge="true" ringTone="${escapeXml(ringToneFor(config))}">`,
    `    <Number url="${escapeXml(whisper)}">${escapeXml(params.number)}</Number>`,
    "  </Dial>",
    "</Response>",
  ].join("\n");
}

export function buildHandoverWhisperTwiml(config: ResolvedConfig, summary: string): string {
  const resultUrl = `${config.publicBaseUrl}/twilio/voice/screen-result`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Gather numDigits="1" timeout="6" action="${escapeXml(resultUrl)}">`,
    `    <Say language="en-GB">Incoming call for ${escapeXml(config.companyName)}. ${escapeXml(summary)} Press 1 to accept.</Say>`,
    "  </Gather>",
    "  <Hangup/>",
    "</Response>",
  ].join("\n");
}

/** Returns the caller to the AI receptionist after nobody answered the handover. */
export function buildHandoverReturnTwiml(
  config: ResolvedConfig,
  opts: { wsUrl: string; clientId?: string; greeting: string }
): string {
  const failoverUrl = `${config.publicBaseUrl}/twilio/voice/failover`;
  const effectiveVoiceId =
    process.env.ELEVENLABS_VOICE_ID?.trim() ||
    config.voice.elevenLabsVoiceId?.trim() ||
    config.voice.voiceId;
  const hints = buildConversationRelayHints(config);
  const speech = conversationSpeechSettings(config);
  const relayOpen = `    <ConversationRelay url="${escapeXml(opts.wsUrl)}" ttsProvider="${escapeXml(config.voice.ttsProvider)}" voice="${escapeXml(effectiveVoiceId)}" language="${escapeXml(config.voice.language)}" transcriptionProvider="${escapeXml(config.voice.transcriptionProvider)}" speechModel="${escapeXml(config.voice.speechModel)}" hints="${escapeXml(hints)}" welcomeGreeting="${escapeXml(opts.greeting)}" dtmfDetection="true" interruptible="${speech.interruptible}" interruptSensitivity="${speech.interruptSensitivity}" speechTimeout="${speech.speechTimeoutMs}" partialPrompts="true" reportInputDuringAgentSpeech="speech" events="speaker-events tokens-played" applicationReconnect="true"`
  const params = [`      <Parameter name="handoverReturn" value="1" />`];
  if (opts.clientId) params.unshift(`      <Parameter name="clientId" value="${escapeXml(opts.clientId)}" />`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    `  <Connect action="${escapeXml(failoverUrl)}">`,
    `${relayOpen}>`,
    ...params,
    "    </ConversationRelay>",
    "  </Connect>",
    "</Response>",
  ].join("\n");
}
