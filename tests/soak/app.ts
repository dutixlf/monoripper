import { defineApp } from '../../src/index'

export default defineApp({ project: 'soak', contexts: {
  api: { entry: './contexts/api.ts', owns: [{ method: '*', path: '/api/*' }] },
  live: { entry: './contexts/live.ts', owns: [{ method: 'GET', path: '/live/*' }] },
  jobs: { entry: './contexts/jobs.ts', owns: [] },
} })
