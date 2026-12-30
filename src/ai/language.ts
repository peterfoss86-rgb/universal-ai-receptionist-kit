import type { SupportedLanguageCode } from "../types/index.js";

export interface LanguageProfile {
  code: SupportedLanguageCode;
  label: string;
  ttsProvider: "ElevenLabs" | "Google" | "Amazon";
  voice: string;
  transcriptionProvider: "Deepgram" | "Google";
  speechModel: string;
}

const PROFILES: Record<SupportedLanguageCode, LanguageProfile> = {
  "en-GB": {
    code: "en-GB",
    label: "English",
    ttsProvider: "ElevenLabs",
    voice: "Fahco4VZzobUeiPqni1S",
    transcriptionProvider: "Deepgram",
    speechModel: "nova-3-general",
  },
  "cy-GB": {
    code: "cy-GB",
    label: "Welsh",
    ttsProvider: "Google",
    voice: "cy-GB-Standard-A",
    transcriptionProvider: "Google",
    speechModel: "long",
  },
  "pl-PL": {
    code: "pl-PL",
    label: "Polish",
    ttsProvider: "ElevenLabs",
    voice: "W0sqKm1Sfw1EzlCH14FQ",
    transcriptionProvider: "Deepgram",
    speechModel: "nova-3-general",
  },
  "ro-RO": {
    code: "ro-RO",
    label: "Romanian",
    ttsProvider: "ElevenLabs",
    voice: "OlBp4oyr3FBAGEAtJOnU",
    transcriptionProvider: "Deepgram",
    speechModel: "nova-3-general",
  },
  "es-ES": {
    code: "es-ES",
    label: "Spanish",
    ttsProvider: "ElevenLabs",
    voice: "6xftrpatV0jGmFHxDjUv",
    transcriptionProvider: "Deepgram",
    speechModel: "nova-3-general",
  },
  "pa-IN": {
    code: "pa-IN",
    label: "Punjabi",
    ttsProvider: "Google",
    voice: "pa-IN-Standard-A",
    transcriptionProvider: "Google",
    speechModel: "long",
  },
  "ur-IN": {
    code: "ur-IN",
    label: "Urdu",
    ttsProvider: "ElevenLabs",
    voice: "UgBBYS2sOqTuMpoF3BR0",
    transcriptionProvider: "Deepgram",
    speechModel: "nova-3-general",
  },
  "fr-FR": {
    code: "fr-FR",
    label: "French",
    ttsProvider: "ElevenLabs",
    voice: "a5n9pJUnAhX4fn7lx3uo",
    transcriptionProvider: "Deepgram",
    speechModel: "nova-3-general",
  },
};

const DETECTORS: Array<{ code: SupportedLanguageCode; pattern: RegExp }> = [
  { code: "cy-GB", pattern: /\b(bore da|prynhawn da|noswaith dda|diolch|os gwelwch yn dda|shwmae|dw i|hoffwn|siarad cymraeg)\b/i },
  { code: "pl-PL", pattern: /\b(dzie[nń] dobry|dzi[eę]kuj[eę]|prosz[eę]|czy mog[eę]|dzień dobry|dobry wiecz[oó]r|m[oó]wi[eę] po polsku)\b/i },
  { code: "ro-RO", pattern: /\b(bun[aă] ziua|mul[tț]umesc|v[aă] rog|vorbesc rom[aâ]n[aă]|bună)\b/i },
  { code: "es-ES", pattern: /\b(hola|buenos d[ií]as|buenas tardes|gracias|por favor|quiero|hablo espa[nñ]ol)\b/i },
  { code: "fr-FR", pattern: /\b(bonjour|bonsoir|merci|s'il vous pla[iî]t|je voudrais|parlez[- ]vous fran[cç]ais)\b/i },
  { code: "pa-IN", pattern: /(ਸਤ ਸ੍ਰੀ ਅਕਾਲ|ਕਿਰਪਾ|ਧੰਨਵਾਦ|\bsat sri akaal\b|\btusi\b|\bmeharbani\b)/i },
  { code: "ur-IN", pattern: /(السلام علیکم|شکریہ|براہ کرم|\bassalam|\bshukriya\b|\bmehrbani\b)/i },
];

export function languageProfile(code: SupportedLanguageCode): LanguageProfile {
  return PROFILES[code] ?? PROFILES["en-GB"];
}

export function detectCallerLanguage(
  utterance: string,
  allowList: SupportedLanguageCode[] = ["en-GB"]
): SupportedLanguageCode {
  const allowed = new Set(allowList.length > 0 ? allowList : ["en-GB"]);
  for (const detector of DETECTORS) {
    if (allowed.has(detector.code) && detector.pattern.test(utterance)) {
      return detector.code;
    }
  }
  return allowed.has("en-GB") ? "en-GB" : allowList[0] ?? "en-GB";
}

export function conversationRelayLanguageMessage(code: SupportedLanguageCode): Record<string, unknown> {
  const profile = languageProfile(code);
  return {
    type: "language",
    ttsLanguage: profile.code,
    transcriptionLanguage: profile.code,
    ttsProvider: profile.ttsProvider,
    voice: profile.voice,
    transcriptionProvider: profile.transcriptionProvider,
    speechModel: profile.speechModel,
  };
}
