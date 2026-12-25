import dns from "node:dns/promises";
import net from "node:net";

export interface ImportedServiceDraft {
  name: string;
  fixedPriceGbp?: number;
  priceNote?: string;
}

export interface WebsiteImportDraft {
  status: "draft_awaiting_owner_approval";
  sourceUrl: string;
  importedAt: string;
  note: string;
  draft: {
    companyName: string;
    greetingTemplate: string;
    businessHoursNote: string | null;
    services: ImportedServiceDraft[];
    faqs: string[];
    excerpt: string;
  };
}

export interface UrlImporterOptions {
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

export function isPrivateOrBlockedIp(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (net.isIPv4(lower)) {
    const parts = lower.split(".").map(Number);
    if (parts.length !== 4 || parts.some((p) => Number.isNaN(p))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (net.isIPv6(lower)) {
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) return true;
    if (lower.startsWith("::ffff:")) {
      return isPrivateOrBlockedIp(lower.slice(7));
    }
    return false;
  }
  return true;
}

export async function validatePublicUrl(
  rawUrl: string,
  dnsLookup?: UrlImporterOptions["dnsLookup"]
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL format");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http and https URLs are allowed");
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "metadata.google.internal"
  ) {
    throw new Error("Private or local hostnames are blocked");
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrBlockedIp(hostname)) {
      throw new Error("Private or loopback IP addresses are blocked");
    }
    return parsed;
  }

  const lookup =
    dnsLookup ??
    (async (h: string) => {
      const addrs = await dns.lookup(h, { all: true });
      return addrs;
    });

  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = await lookup(hostname);
  } catch {
    throw new Error("Could not resolve hostname");
  }

  if (!resolved.length) {
    throw new Error("Hostname did not resolve to an IP address");
  }

  for (const entry of resolved) {
    if (isPrivateOrBlockedIp(entry.address)) {
      throw new Error("Hostname resolves to a private or blocked IP address");
    }
  }

  return parsed;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&pound;/gi, "£")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ");
}

function stripHtmlToLines(html: string): { title: string; h1: string; lines: string[] } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, "")).trim() : "";
  const h1 = h1Match ? decodeHtmlEntities(h1Match[1].replace(/<[^>]+>/g, "")).trim() : "";

  const withoutScripts = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "\n")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "\n");

  const withBreaks = withoutScripts.replace(/<\/(?:p|div|li|h[1-6]|tr|br|section|article)>/gi, "\n");
  const stripped = decodeHtmlEntities(withBreaks.replace(/<[^>]+>/g, " "));
  const lines = stripped
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length >= 3);

  return { title, h1, lines };
}

export function extractDraftFromHtml(sourceUrl: string, html: string): WebsiteImportDraft {
  const { title, h1, lines } = stripHtmlToLines(html);
  const urlHost = new URL(sourceUrl).hostname.replace(/^www\./i, "");

  const rawTitleName = (h1 || title.split(/[|–—-]/)[0] || urlHost).trim();
  const companyName = rawTitleName.length >= 2 && rawTitleName.length <= 80 ? rawTitleName : urlHost;

  // Extract priced services (only prices explicitly stated on the page)
  const services: ImportedServiceDraft[] = [];
  const seenServices = new Set<string>();
  for (const line of lines) {
    const priceMatch = line.match(/^(.{3,65}?)\s*(?:[-–—:]|from)?\s*£\s*(\d+(?:\.\d{1,2})?)/i);
    if (priceMatch) {
      const name = priceMatch[1].replace(/[-–—:]+$/, "").trim();
      const price = Number(priceMatch[2]);
      if (name.length >= 3 && !Number.isNaN(price) && !seenServices.has(name.toLowerCase())) {
        seenServices.add(name.toLowerCase());
        services.push({
          name,
          fixedPriceGbp: price,
          priceNote: /from\s*£/i.test(line) ? `From £${price}` : undefined,
        });
      }
    }
    if (services.length >= 10) break;
  }

  // Extract opening hours line if present
  const hoursLine =
    lines.find((l) =>
      /(?:open|hours|mon(?:day)?\s*[-–to]+\s*(?:fri|sat|sun)|\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*[-–to]+\s*\d{1,2}(?::\d{2})?\s*(?:am|pm))/i.test(
        l
      )
    ) ?? null;

  // Extract FAQ-style questions
  const faqs = lines
    .filter((l) => l.endsWith("?") && l.length >= 12 && l.length <= 140)
    .slice(0, 6);

  const excerpt = lines.slice(0, 12).join(" ").slice(0, 500);

  return {
    status: "draft_awaiting_owner_approval",
    sourceUrl,
    importedAt: new Date().toISOString(),
    note: "Draft extracted from public website — live configuration was NOT modified. Review and approve before applying.",
    draft: {
      companyName,
      greetingTemplate: `Hi, you're through to ${companyName}'s AI receptionist, and this call is recorded. How can I help today?`,
      businessHoursNote: hoursLine,
      services,
      faqs,
      excerpt,
    },
  };
}

export async function importWebsiteKnowledge(
  rawUrl: string,
  opts: UrlImporterOptions = {}
): Promise<WebsiteImportDraft> {
  const validUrl = await validatePublicUrl(rawUrl, opts.dnsLookup);
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxBytes = opts.maxBytes ?? 512 * 1024;
  const fetchImpl = opts.fetchImpl ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(validUrl.toString(), {
      method: "GET",
      redirect: "manual",
      headers: {
        "user-agent": "UniversalAIReceptionist-SetupImporter/1.0",
        accept: "text/html,application/xhtml+xml,text/plain",
      },
      signal: controller.signal,
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new Error("Redirect without location");
      const nextUrl = new URL(location, validUrl).toString();
      // Re-validate redirect target against SSRF rules
      await validatePublicUrl(nextUrl, opts.dnsLookup);
      const redirectedRes = await fetchImpl(nextUrl, {
        method: "GET",
        redirect: "error",
        headers: {
          "user-agent": "UniversalAIReceptionist-SetupImporter/1.0",
          accept: "text/html,application/xhtml+xml,text/plain",
        },
        signal: controller.signal,
      });
      if (!redirectedRes.ok) {
        throw new Error(`Upstream website returned HTTP ${redirectedRes.status}`);
      }
      const html = (await redirectedRes.text()).slice(0, maxBytes);
      return extractDraftFromHtml(nextUrl, html);
    }

    if (!res.ok) {
      throw new Error(`Upstream website returned HTTP ${res.status}`);
    }

    const html = (await res.text()).slice(0, maxBytes);
    return extractDraftFromHtml(validUrl.toString(), html);
  } finally {
    clearTimeout(timer);
  }
}
