import type { AngerLevel, CallerSentiment } from "../types/index.js";

const FRUSTRATED_CUES =
  /\b(?:complaint|complain(?:ing)?|furious|ridiculous|livid|speak\s+to\s+(?:the\s+)?(?:manager|owner|supervisor)|this\s+is\s+(?:a\s+)?joke|unacceptable|disgusting|fed\s+up|sick\s+of|waste\s+of\s+time|useless|appalling)\b/i;

const URGENT_CUES =
  /\b(?:gas\s+leak|smell(?:ing)?\s+gas|flood(?:ing|ed)?|burst\s+pipe|water\s+pouring|no\s+heating|heating\s+(?:is\s+)?(?:off|broken|not\s+working)|boiler\s+(?:dead|broken|not\s+working)|carbon\s+monoxide|no\s+hot\s+water)\b/i;

const VULNERABLE_OCCUPANT =
  /\b(?:baby|babies|infant|newborn|toddler|child|children|kid|kids|elderly|pensioner|disabled|vulnerable)\b/i;

export interface CallerSentimentResult {
  callerSentiment: CallerSentiment;
  angerLevel: AngerLevel;
  priorityEscalation: boolean;
  matchedCue?: string;
}

export function detectRuleBasedAnger(text: string): AngerLevel {
  if (
    /\b(?:ridiculous|furious|livid|useless|terrible|disgusting|unacceptable|fed\s+up|sick\s+of|bloody|fucking|pissed\s+off|speak\s+to\s+(?:a\s+real\s+person|the\s+manager|the\s+owner)|kept\s+repeating|waste\s+of\s+time|complaint|complain(?:ing)?)\b/i.test(
      text
    )
  ) {
    return "angry";
  }
  if (
    /\b(?:frustrated|annoyed|freezing|waiting\s+(?:all\s+day|for\s+hours|ages)|oh\s+my\s+god|come\s+on|already\s+told\s+you)\b/i.test(
      text
    )
  ) {
    return "frustrated";
  }
  return "calm";
}

function claudeMoodToSentiment(
  claudeCallerSentiment?: string,
  claudeAnger?: AngerLevel,
  claudeSentiment?: string
): CallerSentiment | undefined {
  if (claudeCallerSentiment === "urgent" || claudeCallerSentiment === "frustrated" || claudeCallerSentiment === "calm") {
    return claudeCallerSentiment;
  }
  if (claudeAnger === "angry" || claudeAnger === "frustrated") return "frustrated";
  if (claudeSentiment === "angry" || claudeSentiment === "frustrated") return "frustrated";
  if (claudeSentiment === "urgent") return "urgent";
  return undefined;
}

/**
 * Combines Claude structured sentiment/urgency with deterministic UK cues.
 * Urgent safety/vulnerability beats frustration; either one raises priorityEscalation.
 */
export function detectCallerSentiment(params: {
  utterance: string;
  claudeCallerSentiment?: string;
  claudeAngerLevel?: AngerLevel;
  claudeSentiment?: string;
  claudePriorityEscalation?: boolean;
  urgentTriggered?: boolean;
}): CallerSentimentResult {
  const text = params.utterance ?? "";
  const ruleAnger = detectRuleBasedAnger(text);
  const claudeAnger = params.claudeAngerLevel ?? "calm";
  const angerLevel: AngerLevel =
    ruleAnger === "angry" || claudeAnger === "angry"
      ? "angry"
      : ruleAnger === "frustrated" || claudeAnger === "frustrated"
        ? "frustrated"
        : "calm";

  const urgentCue = URGENT_CUES.test(text);
  const vulnerableUrgent = urgentCue && VULNERABLE_OCCUPANT.test(text);
  const frustratedCue = FRUSTRATED_CUES.test(text) || angerLevel !== "calm";
  const claudeMood = claudeMoodToSentiment(
    params.claudeCallerSentiment,
    params.claudeAngerLevel,
    params.claudeSentiment
  );

  let callerSentiment: CallerSentiment = "calm";
  let matchedCue: string | undefined;

  if (params.urgentTriggered || urgentCue || vulnerableUrgent || claudeMood === "urgent") {
    callerSentiment = "urgent";
    matchedCue = vulnerableUrgent
      ? "urgent_vulnerable_occupant"
      : urgentCue
        ? "urgent_uk_cue"
        : params.urgentTriggered
          ? "pack_urgent_keyword"
          : "claude_urgent";
  } else if (frustratedCue || claudeMood === "frustrated") {
    callerSentiment = "frustrated";
    matchedCue = FRUSTRATED_CUES.test(text) ? "frustrated_uk_cue" : "claude_frustrated";
  }

  const priorityEscalation = Boolean(
    params.claudePriorityEscalation ||
      callerSentiment === "urgent" ||
      callerSentiment === "frustrated" ||
      angerLevel === "angry" ||
      angerLevel === "frustrated"
  );

  return { callerSentiment, angerLevel, priorityEscalation, matchedCue };
}

export function mergeCallerSentiment(
  current: CallerSentiment | undefined,
  next: CallerSentiment
): CallerSentiment {
  const rank: Record<CallerSentiment, number> = { calm: 0, frustrated: 1, urgent: 2 };
  const left = current ?? "calm";
  return rank[next] >= rank[left] ? next : left;
}
