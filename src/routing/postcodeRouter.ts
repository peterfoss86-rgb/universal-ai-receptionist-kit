import type { PostcodeCheckResult, PostcodeRoutingConfig } from "../types/index.js";
import { parsePostcodeAttempt, speakUkPostcode } from "./postcodeSpeech.js";

const UK_POSTCODE_REGEX = /^([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})$/;

const NATO_TO_CHAR: Record<string, string> = {
  alpha: "A",
  alfa: "A",
  bravo: "B",
  charlie: "C",
  delta: "D",
  echo: "E",
  foxtrot: "F",
  golf: "G",
  hotel: "H",
  india: "I",
  juliet: "J",
  juliett: "J",
  kilo: "K",
  lima: "L",
  mike: "M",
  november: "N",
  oscar: "O",
  papa: "P",
  quebec: "Q",
  romeo: "R",
  sierra: "S",
  tango: "T",
  uniform: "U",
  victor: "V",
  whiskey: "W",
  whisky: "W",
  xray: "X",
  "x-ray": "X",
  yankee: "Y",
  zulu: "Z",
  zero: "0",
  oh: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

const AMBIGUOUS_PHONETIC: Record<string, string> = {
  B: "B for Bravo",
  D: "D for Delta",
  F: "F for Foxtrot",
  M: "M for Mike",
  N: "N for November",
  P: "P for Papa",
  S: "S for Sierra",
  T: "T for Tango",
};

/**
 * Extracts and normalises a UK postcode from natural speech or NATO phonetic input.
 * Examples:
 *  - "TQ1 4AE" -> "TQ1 4AE"
 *  - "T Q 1, 4 A E" -> "TQ1 4AE"
 *  - "Tango Quebec 1, 4 Alpha Echo" -> "TQ1 4AE"
 *  - "My postcode is ex2 5ab please" -> "EX2 5AB"
 */
export function normaliseUkPostcode(rawInput: string): string | null {
  const parsed = parsePostcodeAttempt(rawInput);
  if (parsed.status === "complete" && parsed.postcode) return parsed.postcode;

  // First try direct compact postcode match inside a longer sentence
  const directMatch = rawInput
    .toUpperCase()
    .match(/\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/);
  if (directMatch) {
    return `${directMatch[1]} ${directMatch[2]}`;
  }

  // Convert NATO phonetic words & spelled-out letters/digits into a compact token stream
  const cleaned = rawInput
    .toLowerCase()
    .replace(/[,.;:!?/]+/g, " ")
    .replace(/\b(?:my|the|postcode|post\s+code|is|it's|its|in|at|for|please|thanks|thank|you)\b/g, " ")
    .trim();

  const tokens = cleaned.split(/\s+/).filter(Boolean);
  const mapped: string[] = [];

  for (const token of tokens) {
    if (NATO_TO_CHAR[token]) {
      mapped.push(NATO_TO_CHAR[token]);
    } else if (/^[a-z0-9]+$/.test(token) && token.length <= 4) {
      mapped.push(token.toUpperCase());
    }
  }

  // Slide across mapped tokens to find a valid UK postcode (5 to 7 alphanumeric chars)
  const joined = mapped.join("");
  for (let start = 0; start < joined.length; start++) {
    for (let len = 7; len >= 5; len--) {
      const candidate = joined.slice(start, start + len);
      if (candidate.length === len) {
        const formatted = `${candidate.slice(0, len - 3)} ${candidate.slice(len - 3)}`;
        if (UK_POSTCODE_REGEX.test(formatted)) {
          return formatted;
        }
      }
    }
  }

  return null;
}

export function buildPhoneticReadback(postcode: string): string {
  return speakUkPostcode(postcode) ?? postcode;
}

export function checkPostcodeServiceArea(
  rawInput: string,
  routingConfig: PostcodeRoutingConfig
): PostcodeCheckResult {
  if (!routingConfig.enabled) {
    const maybeNorm = normaliseUkPostcode(rawInput);
    return {
      rawInput,
      normalisedPostcode: maybeNorm,
      outwardCode: maybeNorm ? maybeNorm.split(" ")[0] : null,
      phoneticReadback: maybeNorm ? buildPhoneticReadback(maybeNorm) : null,
      zone: "not_required",
      surchargeGbp: 0,
      message: "Service-area postcode restriction is disabled for this company.",
    };
  }

  const normalised = normaliseUkPostcode(rawInput);
  if (!normalised) {
    return {
      rawInput,
      normalisedPostcode: null,
      outwardCode: null,
      phoneticReadback: null,
      zone: "invalid",
      surchargeGbp: 0,
      message:
        "I didn't quite catch a valid UK postcode there. Could you spell it out for me, letter by letter?",
    };
  }

  const outwardCode = normalised.split(" ")[0];
  const phoneticReadback = buildPhoneticReadback(normalised);

  const coreSet = new Set(routingConfig.coreOutwardCodes.map((c) => c.toUpperCase()));
  if (coreSet.has(outwardCode)) {
    return {
      rawInput,
      normalisedPostcode: normalised,
      outwardCode,
      phoneticReadback,
      zone: "core",
      surchargeGbp: 0,
      message: `Great, I have ${normalised} (${phoneticReadback}), which is right in our core area at our standard rate.`,
    };
  }

  for (const ext of routingConfig.extendedZones) {
    const extSet = new Set(ext.outwardCodes.map((c) => c.toUpperCase()));
    if (extSet.has(outwardCode)) {
      return {
        rawInput,
        normalisedPostcode: normalised,
        outwardCode,
        phoneticReadback,
        zone: "extended",
        surchargeGbp: ext.surchargeGbp,
        allowedDays: ext.allowedDays,
        message: `I have ${normalised} (${phoneticReadback}). ${ext.disclosure} Would you like me to check availability?`,
      };
    }
  }

  return {
    rawInput,
    normalisedPostcode: normalised,
    outwardCode,
    phoneticReadback,
    zone: "out_of_area",
    surchargeGbp: 0,
    message: routingConfig.outOfAreaMessage,
  };
}
