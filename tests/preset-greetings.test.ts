import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { loadConfigFromDisk, loadIndustryPack, resolveConfig, toCompanyConfig } from "../src/config/loader.js";
import { TRADE_PRESETS } from "../src/clients/presets.js";
import { hydrateCompanyConfig } from "../src/clients/hydrate.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { applyRecordingNotice, buildGreetingText } from "../src/server/twiml.js";
import { DEFAULT_RECORDING_CONSENT } from "../src/clients/extras.js";

const configPath = path.resolve("config/firm-config.json");

async function startServer() {
  const config = loadConfigFromDisk(configPath);
  const bundle = createReceptionistServer(config, { dryRun: true });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return { bundle, baseUrl: `http://127.0.0.1:${port}` };
}

async function stopServer(bundle: ReceptionistServerBundle) {
  await new Promise<void>((resolve) => bundle.wss.close(() => resolve()));
  await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
}

function resolvedFromPreset(presetId: string, extras: Record<string, unknown> = {}) {
  const template = toCompanyConfig(loadConfigFromDisk(configPath));
  const hydrated = hydrateCompanyConfig({
    input: {
      companyName: "Harbour Dental Care",
      preset: presetId,
      ownerPhone: "07700900123",
    },
    template,
    sharedTwilioNumber: template.twilioNumber,
  });
  const pack = loadIndustryPack(hydrated.industryPack, path.resolve("config/packs"));
  return resolveConfig({ ...hydrated, extras: extras as never }, pack);
}

describe("Preset greetings and recording consent", () => {
  const openBundles: ReceptionistServerBundle[] = [];

  afterEach(async () => {
    while (openBundles.length) {
      const bundle = openBundles.pop();
      if (bundle) await stopServer(bundle);
    }
  });

  it("returns preset greetings that open with the company name and mention neither AI nor recording", async () => {
    for (const preset of TRADE_PRESETS) {
      expect(preset.greeting.startsWith("{{companyName}}")).toBe(true);
      expect(preset.greeting.toLowerCase()).not.toMatch(/\bai\b|artificial|virtual assistant|receptionist/);
      expect(preset.greeting.toLowerCase()).not.toContain("record");
      expect(preset.greeting.toLowerCase()).not.toContain("good morning");
    }

    const { bundle, baseUrl } = await startServer();
    openBundles.push(bundle);
    const json = (await fetch(`${baseUrl}/api/clients/presets`).then((r) => r.json())) as {
      presets: Array<{ id: string; greeting: string }>;
    };
    expect(json.presets.length).toBe(TRADE_PRESETS.length);
    for (const preset of json.presets) {
      expect(preset.greeting.startsWith("{{companyName}}")).toBe(true);
      expect(preset.greeting.toLowerCase()).not.toContain("recorded");
      expect(preset.greeting.toLowerCase()).not.toContain("ai receptionist");
    }
  });

  it("adds the recording consent line only when recordingEnabled is true", () => {
    const off = resolvedFromPreset("dental-clinic");
    const spokenOff = buildGreetingText(off);
    expect(spokenOff.startsWith("Harbour Dental Care")).toBe(true);
    expect(spokenOff.toLowerCase()).not.toContain("record");
    expect(spokenOff.toLowerCase()).not.toContain("ai receptionist");
    expect(applyRecordingNotice(off, spokenOff)).toBe(spokenOff);

    const on = resolvedFromPreset("dental-clinic", { recordingEnabled: true });
    const spokenOn = buildGreetingText(on);
    expect(spokenOn.startsWith("Harbour Dental Care")).toBe(true);
    expect(spokenOn).toContain("This call is recorded.");
    expect(spokenOn).toContain(DEFAULT_RECORDING_CONSENT);
    expect(spokenOn.toLowerCase()).not.toContain("ai receptionist");
  });
});
