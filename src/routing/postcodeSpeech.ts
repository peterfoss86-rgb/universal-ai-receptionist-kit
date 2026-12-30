/**
 * UK postcode speech helpers. Spoken read-back is generated here so the TTS
 * never merges digits into numbers such as "fourteen".
 */

const UK_POSTCODE_REGEX = /^([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})$/;

const DIGIT_WORDS: Record<string, string> = {
  "0": "zero",
  "1": "one",
  "2": "two",
  "3": "three",
  "4": "four",
  "5": "five",
  "6": "six",
  "7": "seven",
  "8": "eight",
  "9": "nine",
};

const NATO: Record<string, string> = {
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
  yankee: "Y",
  zulu: "Z",
};

const SPOKEN_DIGITS: Record<string, string> = {
  zero: "0",
  oh: "0",
  o: "0",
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

/** Speech-recognition confusions seen on live UK calls. */
const LETTER_CONFUSIONS: Record<string, string> = {
  // "T" often heard as "C" / "see"
  see: "C",
  sea: "C",
  tea: "T",
  tee: "T",
  queue: "Q",
  cue: "Q",
};

export function isValidUkPostcode(value: string): boolean {
  return UK_POSTCODE_REGEX.test(value.trim().toUpperCase().replace(/\s+/, " "));
}

export function normaliseValidUkPostcode(value: string): string | null {
  const compact = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (compact.length < 5 || compact.length > 7) return null;
  const formatted = `${compact.slice(0, compact.length - 3)} ${compact.slice(compact.length - 3)}`;
  return UK_POSTCODE_REGEX.test(formatted) ? formatted : null;
}

function speakChar(ch: string): string {
  return DIGIT_WORDS[ch] ?? ch;
}

/**
 * Spoken read-back: each character separately, digits as words, pause between
 * outward and inward codes. Example: TQ1 4AE -> "T, Q, one ... four, A, E"
 */
export function speakUkPostcode(postcode: string): string | null {
  const normalised = normaliseValidUkPostcode(postcode);
  if (!normalised) return null;
  const [outward, inward] = normalised.split(" ");
  const outwardSpoken = outward.split("").map(speakChar).join(", ");
  const inwardSpoken = inward.split("").map(speakChar).join(", ");
  return `${outwardSpoken} ... ${inwardSpoken}`;
}

export interface PostcodeAttempt {
  status: "complete" | "partial" | "invalid";
  postcode: string | null;
  missing: "outward" | "inward" | "all" | null;
  spoken: string | null;
  prompt: string;
}

function tokenisePostcodeSpeech(raw: string): string[] {
  let text = raw
    .toLowerCase()
    .replace(/[\u2019']/g, "'")
    .replace(/\bx[\s-]?ray\b/g, "xray")
    .replace(/[,.;:!?/\-]+/g, " ");

  text = text.replace(
    /\b[a-z]\s+(?:for|as\s+in|like|is\s+for)\s+([a-z]+)\b/g,
    (_m, word: string) => (NATO[word] ? ` ${word} ` : _m)
  );

  const tokens: string[] = [];
  for (const tok of text.split(/\s+/).filter(Boolean)) {
    if (NATO[tok]) {
      tokens.push(NATO[tok]);
      continue;
    }
    if (SPOKEN_DIGITS[tok]) {
      tokens.push(SPOKEN_DIGITS[tok]);
      continue;
    }
    if (LETTER_CONFUSIONS[tok]) {
      tokens.push(LETTER_CONFUSIONS[tok]);
      continue;
    }
    if (/^[a-z0-9]+$/.test(tok) && tok.length <= 8) {
      tokens.push(tok.toUpperCase());
    }
  }
  return tokens;
}

function findCompletePostcode(joined: string): string | null {
  for (let start = 0; start <= joined.length - 5; start++) {
    for (let len = Math.min(7, joined.length - start); len >= 5; len--) {
      const candidate = joined.slice(start, start + len);
      const formatted = normaliseValidUkPostcode(candidate);
      if (formatted) return formatted;
    }
  }
  return null;
}

/**
 * Parse a spoken or misheard postcode attempt.
 * Incomplete or invalid input never returns a confirmable postcode.
 */
export function parsePostcodeAttempt(raw: string): PostcodeAttempt {
  const direct = raw.toUpperCase().match(/\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/);
  if (direct) {
    const postcode = `${direct[1]} ${direct[2]}`;
    if (isValidUkPostcode(postcode)) {
      return completeAttempt(postcode);
    }
  }

  const tokens = tokenisePostcodeSpeech(raw);
  const joined = tokens.join("");
  const complete = findCompletePostcode(joined);
  if (complete) return completeAttempt(complete);

  // Outward only, e.g. "TQ1" or "T Q 1"
  const outwardOnly = joined.match(/^([A-Z]{1,2}\d[A-Z\d]?)$/);
  if (outwardOnly) {
    return {
      status: "partial",
      postcode: null,
      missing: "inward",
      spoken: null,
      prompt: `I've got the first part as ${outwardOnly[1].split("").map(speakChar).join(", ")}. Could you give me the last three characters, the number and two letters?`,
    };
  }

  // Inward only, e.g. "4AE"
  const inwardOnly = joined.match(/^(\d[A-Z]{2})$/);
  if (inwardOnly) {
    return {
      status: "partial",
      postcode: null,
      missing: "outward",
      spoken: null,
      prompt: `I've got the last part as ${inwardOnly[1].split("").map(speakChar).join(", ")}. Could you give me the first part of the postcode, the letters and number before that?`,
    };
  }

  // Looks like a postcode attempt but the inward code is digits, e.g. "CQ14 8 8"
  if (/[A-Z]/.test(joined) && /\d/.test(joined)) {
    return {
      status: "invalid",
      postcode: null,
      missing: "all",
      spoken: null,
      prompt:
        "Sorry, I didn't quite catch a full UK postcode there. Could you say the letters and numbers one at a time, with a short pause in the middle?",
    };
  }

  return {
    status: "invalid",
    postcode: null,
    missing: "all",
    spoken: null,
    prompt: "Could you spell the postcode for me, letter by letter and number by number?",
  };
}

function completeAttempt(postcode: string): PostcodeAttempt {
  const spoken = speakUkPostcode(postcode);
  return {
    status: "complete",
    postcode,
    missing: null,
    spoken,
    prompt: spoken
      ? `Just to check, that's ${spoken}. Is that right?`
      : "Could you spell the postcode again for me?",
  };
}

/** True when a token looks like a postcode fragment and must never be stored as a name. */
export function looksLikePostcodeFragment(value: string): boolean {
  const compact = value.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!compact) return false;
  if (normaliseValidUkPostcode(compact)) return true;
  if (/^[A-Z]{1,2}\d[A-Z\d]?$/.test(compact)) return true;
  if (/^\d[A-Z]{2}$/.test(compact)) return true;
  if (/^[A-Z]{1,2}$/.test(compact) && compact.length <= 2) return true;
  return false;
}
