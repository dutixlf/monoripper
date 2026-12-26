import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { checkApp, defineApp } from '../../src/index'

async function fixture(files: Record<string, string>, run: (root: string) => void) {
  const root = await mkdtemp(join(tmpdir(), 'monoripper-imports-'))
  try {
    for (const [name, source] of Object.entries({
      'user/index.ts': 'export default {}', 'billing/index.ts': 'export default {}', ...files,
    })) {
      const path = join(root, name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, source)
    }
    run(root)
  } finally { await rm(root, { recursive: true, force: true }) }
}
const app = defineApp({ project: 'lint', contexts: {
  user: { entry: './user/index.ts', owns: [{ method: '*', path: '/user/*' }] },
  billing: { entry: './billing/index.ts', owns: [{ method: '*', path: '/billing/*' }] },
} })

test('shared utilities are allowed and modules are parsed, never executed', async () => {
  await fixture({
    'user/index.ts': 'import { value } from "../shared"; throw new Error("do not execute"); export {value}',
    'billing/index.ts': 'export {value} from "../shared"',
    'shared.ts': 'export const value=42',
  }, root => expect(checkApp(app, { root })).toEqual([]))
})

test('cross-context aliases resolve against tsconfig and report file/line', async () => {
  await fixture({
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./*'] } } }),
    'user/index.ts': '\nimport { value } from "@/billing/service"; export {value}',
    'billing/service.ts': 'export const value=42',
  }, root => {
    const errors = checkApp(app, { root })
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ code: 'IMPORT_BOUNDARY_VIOLATION', line: 2, file: join(root, 'user/index.ts') })
  })
})

test('a context named shared still has a private boundary', async () => {
  await fixture({ 'user/index.ts': 'import "../billing/service"', 'billing/service.ts': 'export const value=42' }, root => {
    const named = { ...app, contexts: { user: app.contexts.user!, shared: app.contexts.billing! } }
    expect(checkApp(named, { root }).map(error => error.code)).toEqual(['IMPORT_BOUNDARY_VIOLATION'])
  })
})

test('shared barrel cannot hide a dependency on a context', async () => {
  await fixture({
    'user/index.ts': 'export {value} from "../shared/index"',
    'shared/index.ts': 'export {value} from "../billing/service"',
    'billing/service.ts': 'export const value=42',
  }, root => expect(checkApp(app, { root })).toEqual([
    expect.objectContaining({ code: 'IMPORT_BOUNDARY_VIOLATION', file: join(root, 'shared/index.ts') }),
  ]))
})

test('literal dynamic import, require and type imports follow the same boundary', async () => {
  for (const source of ['import("../billing/service")', 'require("../billing/service")', 'export type X=import("../billing/service").X']) {
    await fixture({ 'user/index.ts': source, 'billing/service.ts': 'export type X=string' }, root => {
      expect(checkApp(app, { root })).toContainEqual(expect.objectContaining({ code: 'IMPORT_BOUNDARY_VIOLATION' }))
    })
  }
})

test('computed imports and unresolved local imports fail closed', async () => {
  await fixture({ 'user/index.ts': 'const path="./missing"; import(path); import "./absent"' }, root => {
    const codes = checkApp(app, { root }).map(error => error.code)
    expect(codes).toContain('UNSUPPORTED_DYNAMIC_IMPORT')
    expect(codes).toContain('UNRESOLVED_IMPORT')
  })
})

test('CommonJS loaders and JavaScript behind a declaration file cannot hide a dependency on a context', async () => {
  for (const files of [
    { 'user/index.ts': 'module.require("../billing/service")' },
    { 'user/index.ts': 'import.meta.require("../billing/service")' },
    { 'user/index.ts': 'import "../shared/x"', 'shared/x.js': 'export * from "../billing/service"', 'shared/x.d.ts': 'export const value: number' },
    { 'user/index.ts': 'import "../shared/x.mjs"', 'shared/x.mjs': 'export * from "../billing/service"', 'shared/x.d.mts': 'export const value: number' },
  ] as Record<string, string>[]) {
    await fixture({ 'billing/service.ts': 'export const value=42', ...files }, root => {
      expect(checkApp(app, { root }).map(error => error.code)).toEqual(['IMPORT_BOUNDARY_VIOLATION'])
    })
  }
})

test('a module resolves with its nearest tsconfig, as in Bun', async () => {
  const paths = (target: string) => JSON.stringify({ compilerOptions: { paths: { '~/*': [target] } } })
  await fixture({
    'tsconfig.json': paths('./safe/*'), 'safe/service.ts': 'export const value=1', 'billing/service.ts': 'export const value=42',
    'shared/tsconfig.json': JSON.stringify({ extends: './paths.json' }), 'shared/paths.json': paths('../billing/*'),
    'shared/x.ts': 'export * from "~/service"', 'user/index.ts': 'import "../shared/x"; import "~/service"',
  }, root => expect(checkApp(app, { root })).toEqual([expect.objectContaining({ code: 'IMPORT_BOUNDARY_VIOLATION', file: join(root, 'shared/x.ts') })]))
})

test('assets and packages resolve by the rules of the bundler, whatever tsc settings say', async () => {
  await fixture({
    'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext', paths: { '@/*': ['./*'] } } }),
    'package.json': '{"type":"module"}',
    'user/index.ts': 'import "@/user/a.txt"; import "dep/data.txt"; import "lib"; import "./extensionless"',
    'user/a.txt': 'a', 'user/extensionless.ts': 'export {}',
    'node_modules/dep/package.json': '{"name":"dep"}', 'node_modules/dep/data.txt': 'x',
    'node_modules/lib/package.json': '{"name":"lib","exports":{".":{"bun":"./index.ts"}}}', 'node_modules/lib/index.ts': 'export {}',
  }, root => expect(checkApp(app, { root })).toEqual([]))
  await fixture({
    'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./*'] } } }), 'user/index.ts': 'import "@/billing/a.txt"', 'billing/a.txt': 'a',
  }, root => expect(checkApp(app, { root }).map(error => error.code)).toEqual(['IMPORT_BOUNDARY_VIOLATION']))
})
