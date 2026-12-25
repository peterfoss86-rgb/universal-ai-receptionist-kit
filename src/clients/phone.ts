/**
 * Normalise UK phone numbers to E.164 (+44...).
 * Accepts 07..., 447..., +447..., and spaced/hyphenated variants.
 */
export function normaliseUkPhoneToE164(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  const digits = trimmed.replace(/[^\d+]/g, "");
  let national = digits;
  if (national.startsWith("+")) national = national.slice(1);
  if (national.startsWith("00")) national = national.slice(2);

  if (national.startsWith("44")) {
    national = national.slice(2);
  } else if (national.startsWith("0")) {
    national = national.slice(1);
  }

  if (!/^\d{9,10}$/.test(national)) return null;
  return `+44${national}`;
}

export function phonesMatch(a: unknown, b: unknown): boolean {
  const left = normaliseUkPhoneToE164(a);
  const right = normaliseUkPhoneToE164(b);
  return Boolean(left && right && left === right);
}

export function extractDialledNumber(body: Record<string, unknown> | undefined): string | null {
  if (!body) return null;
  const candidates = [body.To, body.Called, body.CalledVia, body.to, body.called];
  for (const candidate of candidates) {
    const normalised = normaliseUkPhoneToE164(candidate);
    if (normalised) return normalised;
  }
  return null;
}
