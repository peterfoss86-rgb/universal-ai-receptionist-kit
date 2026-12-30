export function answerFromFaq(utterance: string, faqKnowledge?: string): string | undefined {
  const knowledge = faqKnowledge?.trim();
  if (!knowledge) return undefined;
  if (!/\?|do you|are you|can i|where|when|how|parking|pay|payment|card|cash|open|hours|policy/i.test(utterance)) {
    return undefined;
  }

  const lines = knowledge
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  const lower = utterance.toLowerCase();
  const scored = lines
    .map((line) => {
      const words = line.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
      const hits = words.filter((w) => lower.includes(w) || (w.endsWith("ing") && lower.includes(w.slice(0, -3)))).length;
      return { line, hits };
    })
    .filter((row) => row.hits > 0)
    .sort((a, b) => b.hits - a.hits);

  if (scored[0]) {
    return scored[0].line.replace(/^[-*]\s*/, "");
  }

  if (/\b(parking|pay|payment|card|cash|policy|open|hours)\b/i.test(utterance)) {
    return knowledge.split(/\n/)[0]?.trim();
  }
  return undefined;
}
