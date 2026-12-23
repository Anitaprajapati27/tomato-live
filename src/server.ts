import { buildApp } from "./app.js";
import { config } from "./config.js";
import { ensureAdmin } from "./modules/auth/seed.js";
import { reconcileOnStartup, startSweeper } from "./modules/riders/locationStore.js";
import { dispatchQueue } from "./modules/dispatch/queue.js";
import { startDispatchWorker } from "./modules/dispatch/worker.js";
import { startReaper } from "./modules/dispatch/dispatcher.js";
import { closeHub } from "./modules/tracking/hub.js";

const boot = (m: string) => console.log(`[boot] ${m}`);
process.on("unhandledRejection", (e) => { console.error("[boot] unhandledRejection", e); process.exit(1); });
process.on("uncaughtException", (e) => { console.error("[boot] uncaughtException", e); process.exit(1); });

boot(`starting (PORT=${config.PORT}, NODE_ENV=${process.env.NODE_ENV})`);
await ensureAdmin();
boot("admin ensured");
await reconcileOnStartup();
boot("rider status reconciled");
const app = await buildApp();
boot("app built");
const stopSweeper = startSweeper(app.log);
const stopReaper = startReaper(app.log);
const worker = startDispatchWorker(app.log);
boot("workers started");

app.addHook("onClose", async () => {
  stopSweeper();
  stopReaper();
  await worker.close();
  await dispatchQueue.close();
  closeHub();
});

await app.listen({ port: config.PORT, host: "0.0.0.0" });
boot(`listening on 0.0.0.0:${config.PORT}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    setTimeout(() => process.exit(0), 3000).unref(); // open SSE streams must not block shutdown
    app.close().finally(() => process.exit(0));
  });
}