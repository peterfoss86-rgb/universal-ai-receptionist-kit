import { ConversationOrchestrator } from "../ai/orchestrator.js";
import type { ClaudeConversationClient } from "../ai/claudeClient.js";
import type { ReceptionistStore } from "../dashboard/store.js";
import { createCalendarAdapter, type CalendarAdapter } from "../integrations/calendar.js";
import { createFsmAdapter, type FsmAdapter } from "../integrations/fsm.js";
import { SmsService } from "../integrations/sms.js";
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
  const calendar = params.calendar ?? createCalendarAdapter(config, { dryRun: params.dryRun });
  const fsm = params.fsm ?? createFsmAdapter(config, { dryRun: params.dryRun });
  const transferService =
    params.transferService ?? new TwilioTransferService(config, { dryRun: params.dryRun });
  const orchestrator = new ConversationOrchestrator({
    config,
    calendar,
    fsm,
    sms,
    store: params.store,
    claudeClient: params.claudeClient,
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
