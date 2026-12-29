import { defineConfig } from '../../src/index'

export default defineConfig({
  app: './app.ts',
  initial: { api: { replicas: 3 }, live: { replicas: 2 }, jobs: { replicas: 1 } },
  http: { port: 0 },
  admin: { port: 0 },
  control: { port: 0, tokenEnv: 'MONORIPPER_CONTROL_TOKEN' },
  dataDir: process.env.SOAK_DATA_DIR ?? './.monoripper',
  lifecycle: { shutdownTimeoutMs: 10_000, requestTimeoutMs: 15_000, startConcurrency: 2 },
  // The run kills replicas of one context far more often than once per resetAfterMs; the default 30 s pause would outlast its waits.
  recovery: { maxBackoffMs: 2000, unresponsiveMs: 3000 },
  logging: { format: 'json' },
})
