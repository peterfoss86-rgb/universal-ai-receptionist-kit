import crypto from "node:crypto";
import type { CalendarConnection } from "../types/index.js";

export type CalendarOAuthProvider = "google" | "outlook";

export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
}

export interface TokenExchangeResult {
  refreshToken?: string;
  accessToken: string;
  expiresIn: number;
  accountEmail?: string;
}

export function googleOAuthConfig(env: NodeJS.ProcessEnv = process.env): OAuthClientConfig | undefined {
  const clientId = env.GOOGLE_OAUTH_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET?.trim() ?? "";
  if (!clientId || !clientSecret) return undefined;
  return { clientId, clientSecret };
}

export function microsoftOAuthConfig(env: NodeJS.ProcessEnv = process.env): OAuthClientConfig | undefined {
  const clientId = env.MICROSOFT_OAUTH_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.MICROSOFT_OAUTH_CLIENT_SECRET?.trim() ?? "";
  if (!clientId || !clientSecret) return undefined;
  return { clientId, clientSecret };
}

export function oauthRedirectUri(publicBaseUrl: string, provider: CalendarOAuthProvider): string {
  const base = publicBaseUrl.replace(/\/+$/, "");
  return provider === "google" ? `${base}/oauth/google/callback` : `${base}/oauth/microsoft/callback`;
}

export function newOAuthState(): string {
  return crypto.randomBytes(16).toString("hex");
}

export function buildGoogleAuthUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("scope", "https://www.googleapis.com/auth/calendar");
  url.searchParams.set("state", params.state);
  return url.toString();
}

export function buildMicrosoftAuthUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
}): string {
  const url = new URL("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("response_mode", "query");
  url.searchParams.set("scope", "offline_access Calendars.ReadWrite User.Read");
  url.searchParams.set("state", params.state);
  return url.toString();
}

async function postForm(
  url: string,
  body: Record<string, string>,
  fetchImpl: typeof fetch
): Promise<Record<string, unknown>> {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(`OAuth token request failed: HTTP ${res.status}`);
  }
  return json;
}

export async function exchangeGoogleCode(params: {
  code: string;
  redirectUri: string;
  config: OAuthClientConfig;
  fetchImpl?: typeof fetch;
}): Promise<TokenExchangeResult> {
  const json = await postForm(
    "https://oauth2.googleapis.com/token",
    {
      code: params.code,
      client_id: params.config.clientId,
      client_secret: params.config.clientSecret,
      redirect_uri: params.redirectUri,
      grant_type: "authorization_code",
    },
    params.fetchImpl ?? fetch
  );
  const accessToken = String(json.access_token ?? "");
  if (!accessToken) throw new Error("Google did not return an access token.");
  return {
    accessToken,
    refreshToken: json.refresh_token ? String(json.refresh_token) : undefined,
    expiresIn: Number(json.expires_in ?? 3600),
  };
}

export async function exchangeMicrosoftCode(params: {
  code: string;
  redirectUri: string;
  config: OAuthClientConfig;
  fetchImpl?: typeof fetch;
}): Promise<TokenExchangeResult> {
  const json = await postForm(
    "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    {
      code: params.code,
      client_id: params.config.clientId,
      client_secret: params.config.clientSecret,
      redirect_uri: params.redirectUri,
      grant_type: "authorization_code",
    },
    params.fetchImpl ?? fetch
  );
  const accessToken = String(json.access_token ?? "");
  if (!accessToken) throw new Error("Microsoft did not return an access token.");
  return {
    accessToken,
    refreshToken: json.refresh_token ? String(json.refresh_token) : undefined,
    expiresIn: Number(json.expires_in ?? 3600),
  };
}

export async function refreshGoogleAccessToken(params: {
  refreshToken: string;
  config: OAuthClientConfig;
  fetchImpl?: typeof fetch;
}): Promise<TokenExchangeResult> {
  const json = await postForm(
    "https://oauth2.googleapis.com/token",
    {
      refresh_token: params.refreshToken,
      client_id: params.config.clientId,
      client_secret: params.config.clientSecret,
      grant_type: "refresh_token",
    },
    params.fetchImpl ?? fetch
  );
  const accessToken = String(json.access_token ?? "");
  if (!accessToken) throw new Error("Google token refresh failed.");
  return {
    accessToken,
    refreshToken: params.refreshToken,
    expiresIn: Number(json.expires_in ?? 3600),
  };
}

export async function refreshMicrosoftAccessToken(params: {
  refreshToken: string;
  config: OAuthClientConfig;
  fetchImpl?: typeof fetch;
}): Promise<TokenExchangeResult> {
  const json = await postForm(
    "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    {
      refresh_token: params.refreshToken,
      client_id: params.config.clientId,
      client_secret: params.config.clientSecret,
      grant_type: "refresh_token",
      scope: "offline_access Calendars.ReadWrite User.Read",
    },
    params.fetchImpl ?? fetch
  );
  const accessToken = String(json.access_token ?? "");
  if (!accessToken) throw new Error("Microsoft token refresh failed.");
  return {
    accessToken,
    refreshToken: json.refresh_token ? String(json.refresh_token) : params.refreshToken,
    expiresIn: Number(json.expires_in ?? 3600),
  };
}

export function connectionFromTokens(params: {
  clientId: string;
  provider: CalendarOAuthProvider;
  calendarId: string;
  tokens: TokenExchangeResult;
  previousRefreshToken?: string;
}): CalendarConnection | undefined {
  const refreshToken = params.tokens.refreshToken ?? params.previousRefreshToken;
  if (!refreshToken) return undefined;
  return {
    clientId: params.clientId,
    provider: params.provider,
    refreshToken,
    accessToken: params.tokens.accessToken,
    accessTokenExpiresAt: new Date(Date.now() + params.tokens.expiresIn * 1000).toISOString(),
    calendarId: params.calendarId,
    connectedAt: new Date().toISOString(),
    accountEmail: params.tokens.accountEmail,
  };
}

export function oauthSetupMessage(provider: CalendarOAuthProvider): string {
  if (provider === "google") {
    return "Google Calendar is not set up on this server yet. Ask your installer to add GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET. Until then the built-in diary is used.";
  }
  return "Outlook / Microsoft 365 is not set up on this server yet. Ask your installer to add MICROSOFT_OAUTH_CLIENT_ID and MICROSOFT_OAUTH_CLIENT_SECRET. Until then the built-in diary is used.";
}
