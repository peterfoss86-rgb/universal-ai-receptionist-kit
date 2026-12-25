import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";

const configPath = path.resolve("config/firm-config.json");
const saved = {
  PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL,
  RENDER_EXTERNAL_URL: process.env.RENDER_EXTERNAL_URL,
  ADMIN_API_TOKEN: process.env.ADMIN_API_TOKEN,
  NODE_ENV: process.env.NODE_ENV,
};

function restore(key: keyof typeof saved) {
  const value = saved[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  restore("PUBLIC_BASE_URL");
  restore("RENDER_EXTERNAL_URL");
  restore("ADMIN_API_TOKEN");
  restore("NODE_ENV");
});

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  const config = loadConfigFromDisk(configPath);
  const bundle: ReceptionistServerBundle = createReceptionistServer(config, { dryRun: true });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const addr = bundle.httpServer.address();
  if (!addr || typeof addr === "string") throw new Error("no port");
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => bundle.httpServer.close((err) => (err ? reject(err) : resolve())));
  }
}

describe("deploy overrides and admin guard", () => {
  it("overrides publicBaseUrl from PUBLIC_BASE_URL, then RENDER_EXTERNAL_URL, stripping trailing slashes", () => {
    delete process.env.PUBLIC_BASE_URL;
    delete process.env.RENDER_EXTERNAL_URL;
    expect(loadConfigFromDisk(configPath).publicBaseUrl).toBe("https://receptionist.torbayheating.example.co.uk");

    process.env.RENDER_EXTERNAL_URL = "https://example-service.onrender.com/";
    expect(loadConfigFromDisk(configPath).publicBaseUrl).toBe("https://example-service.onrender.com");

    process.env.PUBLIC_BASE_URL = "https://custom.example.co.uk///";
    expect(loadConfigFromDisk(configPath).publicBaseUrl).toBe("https://custom.example.co.uk");
  });

  it("requires the admin token for dashboard and GDPR routes, and leaves health and Twilio open", async () => {
    process.env.ADMIN_API_TOKEN = "test-admin-token";
    process.env.NODE_ENV = "test";
    await withServer(async (baseUrl) => {
      expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
      const incoming = await fetch(`${baseUrl}/twilio/voice/incoming`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "From=%2B447700900000",
      });
      expect(incoming.status).toBe(200);

      expect((await fetch(`${baseUrl}/dashboard`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/sar/%2B447700900311`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/retention/purge`, { method: "POST" })).status).toBe(401);

      expect((await fetch(`${baseUrl}/dashboard?token=test-admin-token`)).status).toBe(200);
      expect(
        (await fetch(`${baseUrl}/api/sar/%2B447700900311`, { headers: { authorization: "Bearer test-admin-token" } })).status
      ).toBe(200);
      expect((await fetch(`${baseUrl}/dashboard?token=wrong`)).status).toBe(401);
    });
  });

  it("locks admin routes in production when ADMIN_API_TOKEN is missing", async () => {
    delete process.env.ADMIN_API_TOKEN;
    process.env.NODE_ENV = "production";
    await withServer(async (baseUrl) => {
      expect((await fetch(`${baseUrl}/dashboard`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
    });
  });
});

