#!/usr/bin/env node
import path from 'node:path';
import { createRelay } from './server.js';

const env = process.env;
const port = Number(env.PORT ?? 8787);
const onRender = env.RENDER === 'true';
if (onRender && !env.DATABASE_URL) {
  console.error('DATABASE_URL is missing. Render deletes local files on every restart, so accounts would be lost. Add a MongoDB address in Environment.');
  process.exit(1);
}
const relay = await createRelay({
  publicUrl: env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${port}`,
  database: env.DATABASE_URL || env.DATABASE_FILE || path.resolve('data/relay.db'),
  ipHeader: env.IP_HEADER || (onRender ? 'cf-connecting-ip' : env.TRUST_PROXY === '1' ? 'x-forwarded-for' : undefined),
  keepAwake: env.KEEP_AWAKE === '1',
});
if (process.argv[2] === 'invite') {
  console.log(`Invite code (one use, 14 days): ${await relay.invite()}`);
  await relay.close();
} else {
  relay.server.listen(port, env.HOST ?? '127.0.0.1', async () => {
    console.log(`CodeBridge server listening on port ${port}`);
    if (!(await relay.db.hasUsers())) console.log(`No accounts yet. Invite code for the first one, at /signup (one use): ${await relay.invite()}`);
  });
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => void relay.close().then(() => process.exit(0)));
}
