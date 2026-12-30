import { describe, expect, it } from "vitest";
import path from "node:path";
import { loadConfigFromDisk, loadIndustryPack, resolveConfig, toCompanyConfig } from "../src/config/loader.js";
import { TRADE_PRESETS } from "../src/clients/presets.js";
import { hydrateCompanyConfig } from "../src/clients/hydrate.js";
import { timeOfDayGreeting } from "../src/clients/timeOfDay.js";
import { buildGreetingText } from "../src/server/twiml.js";

const configPath = path.resolve("config/firm-config.json");

function resolvedGreeting(greetingTemplate: string, timezone = "Europe/London") {
  const template = toCompanyConfig(loadConfigFromDisk(configPath));
  const hydrated = hydrateCompanyConfig({
    input: {
      companyName: "Harbour Dental Care",
      preset: "dental-clinic",
      ownerPhone: "07700900123",
      greeting: greetingTemplate,
    },
    template,
    sharedTwilioNumber: template.twilioNumber,
  });
  const pack = loadIndustryPack(hydrated.industryPack, path.resolve("config/packs"));
  return resolveConfig({ ...hydrated, timezone }, pack);
}

describe("Time-of-day greeting placeholder", () => {
  it("maps London hours to morning, afternoon, and evening", () => {
    expect(timeOfDayGreeting(new Date("2026-12-30T11:59:00Z"), "Europe/London")).toBe("good morning");
    expect(timeOfDayGreeting(new Date("2026-12-30T12:00:00Z"), "Europe/London")).toBe("good afternoon");
    expect(timeOfDayGreeting(new Date("2026-12-30T17:59:00Z"), "Europe/London")).toBe("good afternoon");
    expect(timeOfDayGreeting(new Date("2026-12-30T18:00:00Z"), "Europe/London")).toBe("good evening");
  });

  it("uses the client timezone, defaulting to Europe/London", () => {
    const instant = new Date("2026-12-30T12:30:00Z");
    expect(timeOfDayGreeting(instant)).toBe("good afternoon");
    expect(timeOfDayGreeting(instant, "America/New_York")).toBe("good morning");
  });

  it("replaces {{timeOfDayGreeting}} in preset greetings and leaves a hard-coded good morning unchanged", () => {
    for (const preset of TRADE_PRESETS) {
      expect(preset.greeting.toLowerCase()).not.toContain("good morning");
    }
    expect(TRADE_PRESETS.find((preset) => preset.id === "dental-clinic")?.greeting).toContain("{{timeOfDayGreeting}}");

    const dynamic = resolvedGreeting("{{companyName}}, {{timeOfDayGreeting}}. How can I help with your appointment today?");
    expect(buildGreetingText(dynamic, undefined, new Date("2026-12-30T09:00:00Z"))).toContain("good morning");
    expect(buildGreetingText(dynamic, undefined, new Date("2026-12-30T14:00:00Z"))).toContain("good afternoon");
    expect(buildGreetingText(dynamic, undefined, new Date("2026-12-30T19:00:00Z"))).toContain("good evening");

    const legacy = resolvedGreeting("Harbour Dental Care, good morning. How can I help with your appointment today?");
    const evening = buildGreetingText(legacy, undefined, new Date("2026-12-30T19:00:00Z"));
    expect(evening).toContain("good morning");
    expect(evening).not.toContain("good evening");
  });
});
