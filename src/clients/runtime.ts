import { ConversationOrchestrator } from "../ai/orchestrator.js";
import type { ClaudeConversationClient } from "../ai/claudeClient.js";
import type { ReceptionistStore } from "../dashboard/store.js";
import { createCalendarAdapter, type CalendarAdapter } from "../integrations/calendar.js";
import { StaffDiaryCalendarAdapter } from "../integrations/staffCalendar.js";
import { staffDiariesFromExtras } from "./staffDiaries.js";
import { resolveCalendarAccessToken } from "../integrations/calendarAuth.js";
import { liveCalendarWritesEnabled } from "./extras.js";
import { createFsmAdapter, type FsmAdapter } from "../integrations/fsm.js";
import { SmsService } from "../integrations/sms.js";
import { stopAndDeleteCallRecordings } from "../integrations/recordingConsent.js";
import { TwilioTransferService } from "../integrations/twilioTransfer.js";
import type { ClientProfile, ResolvedConfig } from "../types/index.js";
import { resolveClientConfig } from "./hydrate.js";

export interface ClientRuntime {
  clientId: string;
  companyName: string;
  updatedAt: string;
  client: ClientProfile;
  config: ResolvedConfig;
  sms: SmsService;
  calendar: CalendarAdapter;
  fsm: FsmAdapter;
  orchestrator: ConversationOrchestrator;
  transferService: TwilioTransferService;
}

export function buildClientRuntime(params: {
  client: ClientProfile;
  packsDir: string;
  publicBaseUrl: string;
  store: ReceptionistStore;
  dryRun: boolean;
  nowProvider: () => Date;
  claudeClient?: ClaudeConversationClient;
  calendar?: CalendarAdapter;
  fsm?: FsmAdapter;
  transferService?: TwilioTransferService;
  sms?: SmsService;
}): ClientRuntime {
  const config = resolveClientConfig(params.client.config, params.packsDir, params.publicBaseUrl);
  const sms =
    params.sms ??
    new SmsService(config, {
      dryRun: params.dryRun,
      onSpendGbp: (amt) => params.store.recordSpendGbp(amt, params.nowProvider()),
    });
  const connection = params.store.getCalendarConnection(params.client.id);
  const calendarConfig = connection
    ? {
        ...config,
        calendar: {
          ...config.calendar,
          provider: connection.provider,
          calendarId: connection.calendarId || config.calendar.calendarId,
        },
      }
    : config;
  const calendarLive = liveCalendarWritesEnabled(config, Boolean(connection));
  const calendarOpts = {
    dryRun: calendarLive ? false : params.dryRun,
    clientId: params.client.id,
    getAccessToken: () =>
      resolveCalendarAccessToken({ store: params.store, clientId: params.client.id }),
    onDryRun: (summary: string, payload?: Record<string, unknown>) =>
      params.store.logIntegration({
        clientId: params.client.id,
        kind: "calendar",
        summary,
        payload,
      }),
  };
  const staff = staffDiariesFromExtras(calendarConfig.extras);
  const calendar =
    params.calendar ??
    (staff.length > 0
      ? new StaffDiaryCalendarAdapter(calendarConfig, staff, calendarOpts)
      : createCalendarAdapter(calendarConfig, calendarOpts));
  const secrets = params.store.getClientSecrets(params.client.id);
  const fsm =
    params.fsm ??
    createFsmAdapter(config, {
      dryRun: params.dryRun,
      apiKey: secrets.servicem8ApiKey ?? secrets.poweredNowApiKey,
      accessToken: secrets.jobberAccessToken,
    });
  const transferService =
    params.transferService ?? new TwilioTransferService(config, { dryRun: params.dryRun });
  const orchestrator = new ConversationOrchestrator({
    config,
    calendar,
    fsm,
    sms,
    store: params.store,
    claudeClient: params.claudeClient,
    onRecordingDeclined: async (callSid: string) => {
      await stopAndDeleteCallRecordings({ callSid, dryRun: params.dryRun });
    },
  });

  return {
    clientId: params.client.id,
    companyName: config.companyName,
    updatedAt: params.client.updatedAt,
    client: params.client,
    config,
    sms,
    calendar,
    fsm,
    orchestrator,
    transferService,
  };
}
