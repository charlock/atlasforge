import { createServer } from 'node:http';
import { loadConfig } from './config.mjs';
import { createStore } from './store.mjs';
import { ObjectStorage } from './s3.mjs';
import { bootstrap, createApp } from './app.mjs';

const config = loadConfig();
const store = createStore(config);
const storage = new ObjectStorage(config.s3);

await bootstrap({ config, store, storage });

const server = createServer(createApp({ config, store, storage }));
server.listen(config.port, config.host, () => {
  console.log(
    `[atlasforge] api listening on http://${config.host}:${config.port} ` +
    `(mode=${store.mode}, objectStorage=${storage.configured ? 'configured' : 'not configured'})`,
  );
  if (store.mode === 'dev-memory') {
    console.warn('[atlasforge] DEV-MEMORY MODE: DATABASE_URL is not set. Keys, quota and audit logs live in process memory only.');
  }
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    console.log(`[atlasforge] ${signal} received, shutting down.`);
    server.close(async () => {
      await store.close().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  });
}
