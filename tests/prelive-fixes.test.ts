import { afterEach, describe, expect, it } from "vitest";
import path from "node:path";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { loadConfigFromDisk } from "../src/config/loader.js";
import { createReceptionistServer, type ReceptionistServerBundle } from "../src/server/app.js";
import { buildTwilioSignedUrl, computeTwilioSignature } from "../src/server/twilioSignature.js";

const configPath = path.resolve("config/firm-config.json");
const saved = {
  TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN,
  NODE_ENV: process.env.NODE_ENV,
  PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL,
  RENDER_EXTERNAL_URL: process.env.RENDER_EXTERNAL_URL,
};

function restore(key: keyof typeof saved) {
  const value = saved[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  restore("TWILIO_AUTH_TOKEN");
  restore("NODE_ENV");
  restore("PUBLIC_BASE_URL");
  restore("RENDER_EXTERNAL_URL");
});

async function startServer() {
  const config = loadConfigFromDisk(configPath);
  const bundle: ReceptionistServerBundle = createReceptionistServer(config, { dryRun: true });
  await new Promise<void>((resolve) => bundle.httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = bundle.httpServer.address() as AddressInfo;
  return {
    bundle,
    config,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/conversation-relay`,
  };
}

async function stopServer(bundle: ReceptionistServerBundle) {
  await new Promise<void>((resolve) => bundle.wss.close(() => resolve()));
  await new Promise<void>((resolve) => bundle.httpServer.close(() => resolve()));
}

function nextMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for WS reply")), 5000);
    ws.once("message", (raw) => {
      clearTimeout(timer);
      resolve(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
    });
  });
}

describe("Bug A: ConversationRelay outbound frames (Twilio error 64107)", () => {
  it("does not include latencyMs in the text frame sent back to Twilio", async () => {
    const { bundle, wsUrl } = await startServer();
    const ws = new WebSocket(wsUrl);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      ws.send(JSON.stringify({ type: "setup", callSid: "CA_prelive_latency", from: "+447700900123" }));
      // A returning-caller greeting may or may not be sent on setup; send the prompt and
      // collect frames until the reply to the prompt arrives.
      ws.send(JSON.stringify({ type: "prompt", voicePrompt: "My boiler is not working, can someone come out?" }));

      const frames: Record<string, unknown>[] = [];
      const deadline = Date.now() + 5000;
      let reply: Record<string, unknown> | undefined;
      while (!reply && Date.now() < deadline) {
        const frame = await nextMessage(ws);
        frames.push(frame);
        if (frame.type === "text" && typeof frame.token === "string" && frame.last === true && frames.length >= 1) {
          // The prompt reply is the last text frame; greetings are also text frames,
          // so wait briefly for any further frame only if none has arrived yet.
          reply = frame;
        }
      }
      expect(reply).toBeDefined();
      expect(frames.length).toBeGreaterThan(0);
      for (const frame of frames) {
        expect(frame).not.toHaveProperty("latencyMs");
        expect(Object.keys(frame)).not.toContain("latencyMs");
      }
      expect(reply?.type).toBe("text");
      expect(typeof reply?.token).toBe("string");
      expect((reply?.token as string).length).toBeGreaterThan(0);
    } finally {
      ws.close();
      await stopServer(bundle);
    }
  });
});

describe("Bug B: X-Twilio-Signature validation on POST /twilio/*", () => {
  const authToken = "test_twilio_auth_token_123";
  const form = { From: "+447700900000", To: "+447427135413", CallSid: "CA_sig_test", CallStatus: "ringing" };
  const body = new URLSearchParams(form).toString();

  async function post(baseUrl: string, pathName: string, signature?: string) {
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    if (signature !== undefined) headers["x-twilio-signature"] = signature;
    return fetch(`${baseUrl}${pathName}`, { method: "POST", headers, body });
  }

  it("accepts a correctly signed webhook and rejects invalid or missing signatures", async () => {
    process.env.TWILIO_AUTH_TOKEN = authToken;
    process.env.NODE_ENV = "production";
    process.env.PUBLIC_BASE_URL = "https://universal-ai-receptionist.onrender.com";
    delete process.env.RENDER_EXTERNAL_URL;
    const { bundle, config, baseUrl } = await startServer();
    try {
      const signedUrl = buildTwilioSignedUrl(config.publicBaseUrl, "/twilio/voice/incoming");
      expect(signedUrl).toBe("https://universal-ai-receptionist.onrender.com/twilio/voice/incoming");
      const valid = computeTwilioSignature(authToken, signedUrl, form);

      const ok = await post(baseUrl, "/twilio/voice/incoming", valid);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toContain("<Response>");

      const bad = await post(baseUrl, "/twilio/voice/incoming", "not-a-valid-signature");
      expect(bad.status).toBe(403);

      const missing = await post(baseUrl, "/twilio/voice/incoming");
      expect(missing.status).toBe(403);

      // A signature computed for a different path must not validate.
      const wrongPath = computeTwilioSignature(
        authToken,
        buildTwilioSignedUrl(config.publicBaseUrl, "/twilio/voice/status"),
        form
      );
      expect((await post(baseUrl, "/twilio/voice/incoming", wrongPath)).status).toBe(403);

      // Tampered body params must not validate.
      const tampered = await fetch(`${baseUrl}/twilio/voice/incoming`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": valid },
        body: new URLSearchParams({ ...form, From: "+447700900999" }).toString(),
      });
      expect(tampered.status).toBe(403);

      // Other Twilio POST routes are covered too.
      const statusUrl = buildTwilioSignedUrl(config.publicBaseUrl, "/twilio/voice/status");
      const statusSig = computeTwilioSignature(authToken, statusUrl, form);
      expect((await post(baseUrl, "/twilio/voice/status", statusSig)).status).toBe(204);
      expect((await post(baseUrl, "/twilio/voice/status", "bad")).status).toBe(403);

      // Query strings are part of the signed URL.
      const q = "?callerName=Jane&summary=Leak";
      const whisperSig = computeTwilioSignature(
        authToken,
        buildTwilioSignedUrl(config.publicBaseUrl, `/twilio/transfer/whisper${q}`),
        form
      );
      expect((await post(baseUrl, `/twilio/transfer/whisper${q}`, whisperSig)).status).toBe(200);
    } finally {
      await stopServer(bundle);
    }
  });

  it("bypasses validation when TWILIO_AUTH_TOKEN is unset", async () => {
    delete process.env.TWILIO_AUTH_TOKEN;
    process.env.NODE_ENV = "production";
    const { bundle, baseUrl } = await startServer();
    try {
      expect((await post(baseUrl, "/twilio/voice/incoming")).status).toBe(200);
      expect((await post(baseUrl, "/twilio/voice/incoming", "garbage")).status).toBe(200);
    } finally {
      await stopServer(bundle);
    }
  });

  it("bypasses validation when NODE_ENV is test even if TWILIO_AUTH_TOKEN is set", async () => {
    process.env.TWILIO_AUTH_TOKEN = authToken;
    process.env.NODE_ENV = "test";
    const { bundle, baseUrl } = await startServer();
    try {
      expect((await post(baseUrl, "/twilio/voice/incoming")).status).toBe(200);
    } finally {
      await stopServer(bundle);
    }
  });

  it("matches Twilio's documented signature algorithm example", () => {
    // Example from https://www.twilio.com/docs/usage/security#validating-requests
    const sig = computeTwilioSignature("12345", "https://mycompany.com/myapp.php?foo=1&bar=2", {
      Digits: "1234",
      To: "+18005551212",
      From: "+14158675309",
      Caller: "+14158675309",
      CallSid: "CA1234567890ABCDE",
    });
    expect(sig).toBe("RSOYDt4T1cUTdK1PDd93/VVr8B8=");
  });
});
