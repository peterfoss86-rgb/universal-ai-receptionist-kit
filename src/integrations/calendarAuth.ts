import type { ReceptionistStore } from "../dashboard/store.js";
import type { CalendarConnection } from "../types/index.js";
import {
  googleOAuthConfig,
  microsoftOAuthConfig,
  refreshGoogleAccessToken,
  refreshMicrosoftAccessToken,
} from "./oauth.js";

export async function resolveCalendarAccessToken(params: {
  store: ReceptionistStore;
  clientId: string;
  fetchImpl?: typeof fetch;
}): Promise<string | undefined> {
  const connection = params.store.getCalendarConnection(params.clientId);
  if (!connection) {
    if (params.clientId) {
      return process.env.GOOGLE_CALENDAR_ACCESS_TOKEN?.trim() || process.env.OUTLOOK_GRAPH_ACCESS_TOKEN?.trim() || undefined;
    }
    return undefined;
  }

  const expiresAt = connection.accessTokenExpiresAt ? Date.parse(connection.accessTokenExpiresAt) : 0;
  if (connection.accessToken && expiresAt - Date.now() > 60_000) {
    return connection.accessToken;
  }

  try {
    const refreshed = await refreshConnection(connection, params.fetchImpl ?? fetch);
    if (!refreshed) return connection.accessToken;
    params.store.saveCalendarConnection(refreshed);
    return refreshed.accessToken;
  } catch (err) {
    console.warn(
      `[calendar] Token refresh failed for ${params.clientId}: ${err instanceof Error ? err.message : "unknown"}`
    );
    return connection.accessToken;
  }
}

async function refreshConnection(
  connection: CalendarConnection,
  fetchImpl: typeof fetch
): Promise<CalendarConnection | undefined> {
  if (connection.provider === "google") {
    const config = googleOAuthConfig();
    if (!config) return undefined;
    const tokens = await refreshGoogleAccessToken({
      refreshToken: connection.refreshToken,
      config,
      fetchImpl,
    });
    return {
      ...connection,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? connection.refreshToken,
      accessTokenExpiresAt: new Date(Date.now() + tokens.expiresIn * 1000).toISOString(),
    };
  }

  const config = microsoftOAuthConfig();
  if (!config) return undefined;
  const tokens = await refreshMicrosoftAccessToken({
    refreshToken: connection.refreshToken,
    config,
    fetchImpl,
  });
  return {
    ...connection,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken ?? connection.refreshToken,
    accessTokenExpiresAt: new Date(Date.now() + tokens.expiresIn * 1000).toISOString(),
  };
}
