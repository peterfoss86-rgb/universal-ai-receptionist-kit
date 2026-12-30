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
 * Cold-sales / robocall intent only. Topic words such as "Google listing",
 * "solar panels", or "marketing agency" are not enough on their own — a genuine
 * customer may mention those while asking for a quote or repair.
 */
const COLD_SALES_INTENT_PATTERNS: RegExp[] = [
  /\bwe\s+noticed\s+your\s+website\b/i,
  /\b(?:offer(?:ing)?|sell(?:ing)?|package|promote)\b.{0,50}\b(?:seo|search\s+engine\s+optimisation|google\s+ranking|first\s+page\s+of\s+google)\b/i,
  /\b(?:seo|search\s+engine\s+optimisation)\s+(?:package|services?|offer)\b/i,
  /\bfirst\s+page\s+of\s+google\b/i,
  /\b(?:claim|promote|boost|manage|optimise|optimize)\b.{0,40}\b(?:your\s+)?(?:google\s+)?(?:listing|my\s+business|business\s+profile)\b/i,
  /\bpromote\s+your\s+business\s+on\s+google\b/i,
  /\b(?:advertising\s+package|lead\s+generation(?:\s+agency)?|business\s+directory\s+listing)\b/i,
  /\b(?:calling\s+from|we(?:'re|\s+are)\s+(?:a|an|from))\b.{0,40}\b(?:marketing|seo|lead\s+generation)\s+agency\b.{0,50}\b(?:offer|package|promote|ranking|listing)\b/i,
  /\bsolar\s+panels?\s+grant\b/i,
  /\b(?:we\s+can|we\s+offer|free(?:\s+government)?)\b.{0,40}\bsolar\s+panels?\b/i,
  /\bsolar\s+panels?\b.{0,40}\b(?:grant|government\s+scheme|free\s+installation)\b/i,
  /\b(?:ppi|payment\s+protection(?:\s+insurance)?)\b.{0,40}\b(?:claim|refund|compensation)\b/i,
  /\b(?:calling\s+about|claim(?:ing)?\s+(?:back\s+)?)\s*(?:your\s+)?ppi\b/i,
  /\b(?:energy\s+broker|card\s+terminal\s+rates|merchant\s+services)\b/i,
  /\b(?:press\s+1\s+to\s+speak\s+to\s+an\s+advisor|automated\s+message\s+regarding\s+your\s+business)\b/i,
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
 * Detects automated robocalls and cold sales calls where the caller is offering
 * to sell something. Genuine customers who merely mention Google, solar, or
 * marketing are not treated as spam.
 */
export function detectSpamOrSalesCall(utterance: string): {
  isSpam: boolean;
  reason?: string;
} {
  for (const rx of COLD_SALES_INTENT_PATTERNS) {
    if (rx.test(utterance)) {
      return {
        isSpam: true,
        reason: "Cold sales / robocall pitch detected",
      };
    }
  }
  return { isSpam: false };
}
