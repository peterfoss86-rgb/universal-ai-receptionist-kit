import "dotenv/config";
import path from "node:path";
import { loadConfigFromDisk } from "./config/loader.js";
import { initializeStorePersistence } from "./dashboard/redisPersistence.js";
import { createReceptionistServer } from "./server/app.js";
import { startReminderScheduler } from "./dashboard/reminders.js";

const configPath =
  process.env.COMPANY_CONFIG_PATH ?? path.resolve("config/firm-config.json");
const storeFilePath =
  process.env.STORE_FILE_PATH ?? path.resolve("data/receptionist-store.json");
const port = Number(process.env.PORT ?? 3080);
const dryRun = process.env.DRY_RUN !== "false";

async function main(): Promise<void> {
  const config = loadConfigFromDisk(configPath);
  const bundle = createReceptionistServer(config, {
    dryRun,
    storeFilePath,
  });

  const persistence = await initializeStorePersistence({
    store: bundle.store,
    filePath: storeFilePath,
  });
  bundle.store.seedDefaultClientIfEmpty();
  await bundle.store.flush();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[persistence] ${signal} received; flushing store before exit.`);
    try {
      await bundle.store.flush();
      await bundle.store.closePersistence();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[persistence] Failed to flush store on shutdown: ${message}`);
    }
    bundle.wss.close();
    bundle.httpServer.close(() => process.exit(0));
  };

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });

  bundle.httpServer.listen(port, "0.0.0.0", () => {
    console.log(
      `[${config.companyName}] Universal AI Receptionist (${config.pack.packId}) listening on http://0.0.0.0:${port} (dryRun=${dryRun})`
    );
    console.log(`Dashboard: http://localhost:${port}/dashboard`);
    console.log(`[persistence] storage=${persistence.mode}`);
    startReminderScheduler({ run: () => bundle.runReminders() });
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
