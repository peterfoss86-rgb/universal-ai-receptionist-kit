/**
 * Professional British receptionist manners.
 * Deterministic handling for small talk, AI-identity questions, off-topic questions,
 * UK slang normalisation, and a professional-language filter (never terms of endearment).
 */

export const ENDEARMENTS = [
  "love",
  "babe",
  "baby girl",
  "hun",
  "honey",
  "darling",
  "mate",
  "pet",
  "duck",
  "sweetheart",
  "sweetie",
  "dear",
  "dearie",
  "gorgeous",
  "handsome",
  "buddy",
  "pal",
  "fella",
  "sunshine",
  "boss",
  "chief",
  "bruv",
  "bro",
  "my friend",
];

const ENDEARMENT_RE = new RegExp(
  `(^|[\\s,])(?:${ENDEARMENTS.map((w) => w.replace(/ /g, "\\s+")).join("|")})(?=[\\s,.!?]|$)`,
  "gi"
);

/** Remove terms of endearment used as a form of address, keeping the sentence natural. */
export function stripEndearments(text: string): string {
  let removed = false;
  let out = text.replace(ENDEARMENT_RE, (...args: unknown[]) => {
    const match = args[0] as string;
    const lead = args[1] as string;
    const offset = args[2] as number;
    const full = args[3] as string;
    const word = match.slice(lead.length).toLowerCase();
    const after = full.slice(offset + match.length).trimStart();
    if ((word === "lovely" || word === "dear") && /^[a-z]/i.test(after)) return match;
    removed = true;
    return lead === "," ? "" : lead;
  });
  if (!removed) return text;
  out = out
    .replace(/,\s*\./g, ".")
    .replace(/\s+([,.!?])/g, "$1")
    .replace(/,\s*,/g, ",")
    .replace(/^[,\s]+/, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(/,$/, ".");
  if (out) out = out.charAt(0).toUpperCase() + out.slice(1);
  return out || "Of course.";
}

export function containsEndearment(text: string): boolean {
  return stripEndearments(text) !== text && ENDEARMENT_RE.test(text) === false ? true : stripEndearments(text) !== text;
}

const SLANG: Array<[RegExp, string]> = [
  [/([a-z])'s packed in\b/gi, "$1 is broken"],
  [/\bpacked in\b/gi, "broken"],
  [/\bpacked up\b/gi, "broken"],
  [/\bon the blink\b/gi, "not working"],
  [/\bon the fritz\b/gi, "not working"],
  [/\bknackered\b/gi, "broken"],
  [/\bkaput\b/gi, "broken"],
  [/\bgiven up the ghost\b/gi, "stopped working"],
  [/\bconked out\b/gi, "stopped working"],
  [/\bplaying up\b/gi, "not working properly"],
  [/\bme (?=(boiler|heating|hot water|radiators?|rads|sink|shower|tap|car|appointment|booking|kitchen|bathroom|house|mum|dad|wife|husband|name|number|postcode)\b)/gi, "my "],
  [/\bnowt\b/gi, "nothing"],
  [/\bowt\b/gi, "anything"],
  [/\bsorta\b/gi, "sort of"],
];

/** Normalise UK slang so downstream booking logic understands it. */
export function normaliseUkSlang(utterance: string): string {
  let out = utterance;
  for (const [rx, replacement] of SLANG) out = out.replace(rx, replacement);
  return out;
}

const SMALL_TALK: Array<{ rx: RegExp; reply: string }> = [
  { rx: /\bhappy new year\b/i, reply: "Happy New Year to you too. How can I help you today?" },
  { rx: /\bmerry christmas\b/i, reply: "Merry Christmas to you too. How can I help you today?" },
  { rx: /\bhappy (birthday|easter|holidays)\b/i, reply: "Thank you, that is very kind. How can I help you today?" },
  {
    rx: /\b(?:how are you|how'?re you|how are things|how'?s it going|how are you doing|you alright|you all right|how do you do)\b/i,
    reply: "I'm very well, thank you for asking. How can I help you today?",
  },
  { rx: /\b(?:busy day|been busy|keeping busy|busy one)\b/i, reply: "It has been a busy day, thank you for asking. What can I do for you?" },
  {
    rx: /\b(?:lovely|nice|beautiful|horrible|awful|terrible|cold|wet|miserable|glorious) (?:weather|day|morning|afternoon)|\bweather\b.*\b(?:today|isn't it|innit)\b/i,
    reply: "It certainly is. Now, how can I help you today?",
  },
];

const THANKS_ONLY = /^(?:oh,?\s*)?(?:thanks|thank you|cheers|ta|thanking you)(?:\s+(?:very much|so much|a lot))?[\s,.!]*(?:(?:love|mate|dear|darling|hun|babe|pet|duck)[\s,.!]*)?$/i;

const AI_QUESTION =
  /\b(?:are|am i (?:speaking|talking) to)\s+(?:you\s+)?(?:a\s+|an\s+)?(?:ai|robot|bot|machine|computer|automated|recording|real person|human)\b|\bis (?:this|that)\s+(?:a\s+|an\s+)?(?:ai|robot|bot|machine|recording)\b|\bam i talking to a (?:real )?(?:person|human)\b/i;

export interface MannersReply {
  spokenText: string;
  kind: "small_talk" | "thanks" | "ai_identity";
}

/**
 * Returns a short professional reply for small talk, thanks, or a direct question about being an AI.
 * Returns undefined when the utterance carries a real request that the normal flow should handle.
 */
export function mannersReply(utterance: string, companyName: string): MannersReply | undefined {
  const text = utterance.trim();
  if (AI_QUESTION.test(text)) {
    return {
      kind: "ai_identity",
      spokenText: `Yes, I'm the virtual assistant for ${companyName}. I can help with bookings, questions and messages, or arrange for someone to call you back. How can I help?`,
    };
  }
  if (THANKS_ONLY.test(text)) {
    return { kind: "thanks", spokenText: "You're welcome. Is there anything else I can help with?" };
  }
  // Only treat as small talk when there is no actual request in the same sentence.
  const hasRequest = /\b(?:book|booking|appointment|repair|broken|not working|quote|price|cancel|reschedule|leak|boiler|emergency|call(?:\s+me)? back)\b/i.test(
    normaliseUkSlang(text)
  );
  if (hasRequest) return undefined;
  for (const item of SMALL_TALK) {
    if (item.rx.test(text)) return { kind: "small_talk", spokenText: item.reply };
  }
  return undefined;
}

const OFF_TOPIC =
  /\b(?:who won|football|weather forecast|what time is it|what'?s the time|tell me a joke|capital of|prime minister|lottery|recipe)\b/i;

export function offTopicReply(utterance: string): string | undefined {
  if (!OFF_TOPIC.test(utterance)) return undefined;
  return "I'm afraid I can't help with that one, but I'm happy to help with anything for the business. What can I do for you?";
}

const UNKNOWN_BUSINESS_FACT =
  /\b(?:do you (?:offer|do|sell|provide|accept|take)|are you (?:open|able)|can you (?:do|fit|supply)|is there (?:parking|a car park)|do you have)\b/i;

/** Unknown business fact: never invent; offer a callback. Only used when the FAQ has no answer. */
export function unknownBusinessFactReply(utterance: string): string | undefined {
  if (!UNKNOWN_BUSINESS_FACT.test(utterance)) return undefined;
  return "I don't have that information to hand, so I'll arrange for someone to call you back to confirm. Could I take your name, please?";
}
