import "dotenv/config";
import path from "node:path";
import { loadConfigFromDisk } from "./config/loader.js";
import { createReceptionistServer } from "./server/app.js";

const configPath =
  process.env.COMPANY_CONFIG_PATH ?? path.resolve("config/firm-config.json");
const storeFilePath =
  process.env.STORE_FILE_PATH ?? path.resolve("data/receptionist-store.json");
const port = Number(process.env.PORT ?? 3080);
const dryRun = process.env.DRY_RUN !== "false";

const config = loadConfigFromDisk(configPath);
const { httpServer } = createReceptionistServer(config, {
  dryRun,
  storeFilePath,
});

httpServer.listen(port, "0.0.0.0", () => {
  console.log(
    `[${config.companyName}] Universal AI Receptionist (${config.pack.packId}) listening on http://0.0.0.0:${port} (dryRun=${dryRun})`
  );
  console.log(`Dashboard: http://localhost:${port}/dashboard`);
});
