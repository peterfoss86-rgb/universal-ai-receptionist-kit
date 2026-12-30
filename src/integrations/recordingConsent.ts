// Stops and deletes any Twilio recordings for a call when the caller declines recording.
// Never calls Twilio in dry-run or when Twilio credentials are missing.
export async function stopAndDeleteCallRecordings(params: {
  callSid: string;
  dryRun: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{ attempted: boolean; deleted: number }> {
  const accountSid = (process.env.TWILIO_ACCOUNT_SID ?? "").trim();
  const authToken = (process.env.TWILIO_AUTH_TOKEN ?? "").trim();
  if (params.dryRun || !accountSid || !authToken || !/^CA[0-9a-fA-F]{32}$/.test(params.callSid)) {
    return { attempted: false, deleted: 0 };
  }
  const doFetch = params.fetchImpl ?? fetch;
  const auth = `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`;
  const base = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}`;
  let deleted = 0;
  try {
    const list = await doFetch(`${base}/Calls/${params.callSid}/Recordings.json`, {
      headers: { Authorization: auth },
    });
    if (!list.ok) return { attempted: true, deleted };
    const json = (await list.json().catch(() => ({}))) as {
      recordings?: Array<{ sid?: string; status?: string }>;
    };
    for (const rec of json.recordings ?? []) {
      if (!rec.sid) continue;
      if (rec.status === "in-progress" || rec.status === "paused") {
        await doFetch(`${base}/Calls/${params.callSid}/Recordings/${rec.sid}.json`, {
          method: "POST",
          headers: { Authorization: auth, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ Status: "stopped" }).toString(),
        }).catch(() => undefined);
      }
      const del = await doFetch(`${base}/Recordings/${rec.sid}.json`, {
        method: "DELETE",
        headers: { Authorization: auth },
      }).catch(() => undefined);
      if (del && (del.ok || del.status === 404)) deleted += 1;
    }
  } catch (err) {
    console.warn(`[recording] could not stop/delete recording: ${err instanceof Error ? err.message : "unknown"}`);
  }
  return { attempted: true, deleted };
}
