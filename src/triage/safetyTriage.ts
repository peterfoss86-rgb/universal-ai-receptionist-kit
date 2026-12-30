import type { ResolvedConfig, SafetyRule, SafetyTriageResult } from "../types/index.js";

/**
 * Universal PCI-DSS Voice Card Guard (always active for every industry).
 * Refuses debit/credit card numbers, CVVs, or spoken payment card offers.
 */
const PCI_CARD_PATTERNS: RegExp[] = [
  /\b(?:debit|credit|visa|mastercard|amex|bank)\s+card\s*(?:number|details)?\b/i,
  /\b(?:pay|take\s+payment)\s+(?:by|with|over\s+the\s+phone\s+with)\s+(?:my\s+)?card\b/i,
  /\b(?:read|give)\s+(?:you\s+)?(?:my\s+)?(?:card\s+number|16\s+digits|cvv|security\s+code)\b/i,
  /(?:\b\d{4}[\s-]?){3,4}\d{3,4}\b/,
];

/**
 * Universal Life-Safety 999 Fallback (always active regardless of industry pack).
 */
const UNIVERSAL_999_RULE: SafetyRule = {
  id: "universal_999_life_safety",
  name: "Universal UK 999 Life-Safety Fallback",
  severity: "level0_life_safety",
  patterns: [
    "\b(?:on\s+fire|flames\s+coming|smoke\s+filling)\b",
    "\b(?:unconscious|not\s+breathing|collapsed|heart\s+attack|choking)\b",
    "\bimmediate\s+danger\s+to\s+life\b",
    "\bneed\s+an?\s+(?:ambulance|fire\s+brigade|police)\b",
  ],
  emergencyNumber: "999",
  script:
    "If anyone is in immediate danger, unconscious, or there is a fire, please hang up and call 999 straight away.",
  blockBooking: true,
  alertTag: "LIFE SAFETY REDIRECT (999)",
};

/**
 * Clear pitches aimed at the business. Topic words alone, or a customer saying
 * "we can get solar panels fitted", must not end the call.
 */
const PITCH_TO_BUSINESS_PATTERNS: RegExp[] = [
  /\bwe\s+noticed\s+your\s+website\b/i,
  /\b(?:we\s+can|we(?:'ll|\s+will)|we(?:'re|\s+are)\s+offering|get)\b.{0,40}\byour\s+(?:business|website|company|firm)\b.{0,50}\b(?:first\s+page\s+of\s+google|google\s+ranking|seo)\b/i,
  /\b(?:offer(?:ing)?|sell(?:ing)?)\b.{0,40}\b(?:seo\s+package|seo\s+services?)\b/i,
  /\b(?:seo\s+package|seo\s+services?)\b.{0,40}\b(?:for\s+your|offer)\b/i,
  /\b(?:claim|promote|boost|manage)\b.{0,30}\byour\s+(?:google\s+)?(?:listing|business\s+profile|my\s+business)\b/i,
  /\bpromote\s+your\s+business\s+on\s+google\b/i,
  /\b(?:calling\s+from|i(?:'m|\s+am)\s+calling\s+from)\b.{0,50}\b(?:lead\s+generation|marketing|seo)\s+agency\b.{0,40}\b(?:offer|sell|package)\b/i,
  /\blead\s+generation\s+agency\b.{0,40}\b(?:to\s+offer|offer(?:ing)?\s+you)\b/i,
  /\b(?:we(?:'re|\s+are)\s+offering|we\s+can\s+(?:fit|install|offer)|offering\s+free)\b.{0,40}\bsolar\s+panels?\b.{0,50}\b(?:government|scheme|grant|your\s+(?:home|business|property|roof))\b/i,
  /\bwe(?:'re|\s+are)\s+offering\s+free\s+solar\s+panels?\b/i,
  /\bwe\s+can\s+fit\s+solar\s+panels?\b.{0,40}\b(?:grant|scheme|free)\b/i,
  /\b(?:calling\s+about|claim(?:ing)?)\b.{0,20}\b(?:your\s+)?(?:ppi|payment\s+protection)\b/i,
  /\b(?:ppi|payment\s+protection(?:\s+insurance)?)\b.{0,30}\b(?:claim|refund|compensation)\b/i,
  /\b(?:calling\s+from|we(?:'re|\s+are)\s+(?:an?\s+)?)\b.{0,20}\benergy\s+broker\b.{0,40}\b(?:offer|rates|switch|save)\b/i,
  /\b(?:offer(?:ing)?|your)\b.{0,20}\b(?:card\s+terminal\s+rates|merchant\s+services)\b/i,
  /\b(?:press\s+1\s+to\s+speak\s+to\s+an\s+advisor|automated\s+message\s+regarding\s+your\s+business)\b/i,
];

const GENUINE_SERVICE_REQUEST_PATTERNS: RegExp[] = [
  /\b(?:boiler|plumber|radiator|leak(?:ing)?|heating|quote|repair|broken|appointment|booking)\b/i,
  /\bi\s+found\s+you\b/i,
  /\b(?:i\s+need|my\s+(?:son|boiler|radiator|heating))\b/i,
];

function matchesAny(text: string, patterns: string[]): boolean {
  return patterns.some((p) => new RegExp(p, "i").test(text));
}

/**
 * Deterministic, zero-LLM-bypass safety triage.
 * Runs BEFORE any LLM prompt or booking action on every caller utterance.
 */
export function runSafetyTriage(
  utterance: string,
  config: ResolvedConfig,
  contextText = ""
): SafetyTriageResult {
  const combined = `${contextText} ${utterance}`.trim();

  // 1. Check active industry pack safety rules (plus any company extraSafetyRules)
  for (const rule of config.mergedSafetyRules) {
    if (!matchesAny(utterance, rule.patterns)) {
      continue;
    }

    // Check regional override (e.g. Northern Ireland 0800 002 001)
    if (rule.regionalOverrides) {
      for (const regional of rule.regionalOverrides) {
        if (matchesAny(combined, regional.patterns)) {
          return {
            triggered: true,
            ruleId: `${rule.id}:${regional.region.toLowerCase().replace(/\s+/g, "_")}`,
            ruleName: `${rule.name} (${regional.region})`,
            severity: rule.severity,
            emergencyNumber: regional.emergencyNumber,
            spokenResponse: regional.script,
            blockBooking: rule.blockBooking,
            alertTag: rule.alertTag,
          };
        }
      }
    }

    // Check symptom / immediate escalation variant (e.g. CO alarm + headache -> 999 + 0800 111 999)
    if (
      rule.escalationPatterns &&
      rule.escalationScript &&
      matchesAny(combined, rule.escalationPatterns)
    ) {
      return {
        triggered: true,
        ruleId: `${rule.id}:escalated`,
        ruleName: `${rule.name} (Escalated)`,
        severity: rule.severity,
        emergencyNumber: rule.escalationNumber ?? rule.emergencyNumber,
        spokenResponse: rule.escalationScript,
        blockBooking: rule.blockBooking,
        alertTag: rule.alertTag,
      };
    }

    return {
      triggered: true,
      ruleId: rule.id,
      ruleName: rule.name,
      severity: rule.severity,
      emergencyNumber: rule.emergencyNumber,
      spokenResponse: rule.script,
      blockBooking: rule.blockBooking,
      alertTag: rule.alertTag,
    };
  }

  // 2. Universal 999 Life-Safety Fallback (always on for any company)
  if (matchesAny(utterance, UNIVERSAL_999_RULE.patterns)) {
    return {
      triggered: true,
      ruleId: UNIVERSAL_999_RULE.id,
      ruleName: UNIVERSAL_999_RULE.name,
      severity: UNIVERSAL_999_RULE.severity,
      emergencyNumber: UNIVERSAL_999_RULE.emergencyNumber,
      spokenResponse: UNIVERSAL_999_RULE.script,
      blockBooking: true,
      alertTag: UNIVERSAL_999_RULE.alertTag,
    };
  }

  // 3. Universal PCI-DSS Payment Card Guard (never capture card numbers over voice)
  if (PCI_CARD_PATTERNS.some((rx) => rx.test(utterance))) {
    return {
      triggered: true,
      ruleId: "universal_pci_card_guard",
      ruleName: "No Payment Card Details Over Voice",
      severity: "pci_blocked",
      spokenResponse:
        "Please don't read out any card numbers—for your security, we never take debit or credit card details over the phone. Payment is handled separately after we confirm your booking.",
      blockBooking: false,
      alertTag: "PCI CARD BLOCKED",
    };
  }

  // 4. Level 1 Urgent check from active industry pack
  const lower = utterance.toLowerCase();
  const urgentMatched = config.pack.urgentKeywords.some((kw) =>
    lower.includes(kw.toLowerCase())
  );

  if (urgentMatched) {
    return {
      triggered: false,
      severity: "level1_urgent",
      blockBooking: false,
      urgentTriggered: true,
    };
  }

  return {
    triggered: false,
    severity: "level2_routine",
    blockBooking: false,
  };
}

/**
 * Detects automated robocalls and cold sales calls only when the caller is
 * clearly pitching to the business. If the transcript is uncertain, the call
 * continues so the owner can review it.
 */
export function detectSpamOrSalesCall(utterance: string): {
  isSpam: boolean;
  reason?: string;
} {
  const pitching = PITCH_TO_BUSINESS_PATTERNS.some((rx) => rx.test(utterance));
  if (!pitching) {
    return { isSpam: false };
  }

  const genuineRequest = GENUINE_SERVICE_REQUEST_PATTERNS.some((rx) => rx.test(utterance));
  const unmistakablePitch =
    /\b(?:we\s+noticed\s+your\s+website|calling\s+from|we(?:'re|\s+are)\s+offering|offer(?:ing)?\s+you|claim\s+your|press\s+1|automated\s+message)\b/i.test(
      utterance
    );
  if (genuineRequest && !unmistakablePitch) {
    return { isSpam: false };
  }

  return {
    isSpam: true,
    reason: "Cold sales / robocall pitch detected",
  };
}
