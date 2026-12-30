import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const project = resolve(import.meta.dir, '..')
async function run(args: string[], cwd: string) {
  const child = Bun.spawn(args, { cwd, stdout: 'inherit', stderr: 'inherit' })
  if (await child.exited !== 0) throw new Error(`Command failed: ${args.slice(0, 3).join(' ')}`)
}
async function output(args: string[], cwd: string) {
  const child = Bun.spawn(args, { cwd, stdout: 'pipe', stderr: 'inherit' })
  const text = await new Response(child.stdout).text()
  if (await child.exited !== 0) throw new Error(`Command failed: ${args.join(' ')}`)
  return text
}
/** Compiles a strict consumer against the published declarations with both module resolutions TypeScript users have. */
async function compile(directory: string, source: string) {
  await writeFile(join(directory, 'consumer.ts'), source)
  for (const [module, moduleResolution] of [['ESNext', 'Bundler'], ['NodeNext', 'NodeNext']]) {
    await writeFile(join(directory, 'tsconfig.json'), JSON.stringify({ files: ['consumer.ts'], compilerOptions: { strict: true, noEmit: true, target: 'ESNext', module, moduleResolution,
      skipLibCheck: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true, types: ['bun'] } }))
    await run([process.execPath, 'node_modules/typescript/bin/tsc', '-p', '.'], directory)
  }
  await rm(join(directory, 'tsconfig.json'))
}
/** The installed command, started through its bin link, checks, packs and serves a release. */
async function cli(directory: string) {
  const bin = join(directory, 'node_modules/.bin/monoripper')
  const { version } = await Bun.file(join(project, 'package.json')).json()
  if ((await output([bin, '--version'], directory)).trim() !== version) throw new Error('The installed command reports another version')
  if (JSON.parse(await output([bin, 'check', '--app', 'app.ts'], directory)).status !== 'PASS') throw new Error('The installed command failed its import check')
  const { digest } = JSON.parse(await output([bin, 'pack', '--app', 'app.ts', '--out', 'cli.tar.gz'], directory))
  await writeFile(join(directory, 'cli.config.ts'), `export default {release:'./cli.tar.gz',initial:{api:{replicas:1}},http:{port:0},dataDir:'./cli-state'}\n`)
  const child = Bun.spawn([bin, 'serve', '--config', 'cli.config.ts'], { cwd: directory, stdout: 'pipe', stderr: 'inherit' })
  try {
    const { value } = await child.stdout.getReader().read()
    if (!value) throw new Error('The installed command did not start')
    const { url, workers } = JSON.parse(new TextDecoder().decode(value).split('\n')[0]!)
    if ((await fetch(new URL('/status', url))).status !== 200 || workers[0].release !== digest) throw new Error('The installed command does not serve its release')
  } finally { child.kill('SIGTERM') }
  if (await child.exited !== 0) throw new Error('The installed command did not stop cleanly')
  console.log('PASS: the installed command checks, packs and serves a release')
  if (Bun.semver.order(Bun.version, '1.5.0') < 0) { console.log('SKIP: monoripper compile needs Bun 1.5'); return }
  await writeFile(join(directory, 'source.config.ts'), `export default {app:'./app.ts',initial:{api:{replicas:1}},http:{port:0}}\n`)
  await output([bin, 'compile', '--config', 'source.config.ts', '--out', 'executable'], directory)
  const executable = Bun.spawn([join(directory, 'executable')], { cwd: tmpdir(), stdout: 'pipe', stderr: 'inherit' })
  try {
    const { value } = await executable.stdout.getReader().read()
    if (!value) throw new Error('The executable did not start')
    if ((await fetch(new URL('/status', JSON.parse(new TextDecoder().decode(value).split('\n')[0]!).url))).status !== 200) throw new Error('The executable does not serve its context')
  } finally { executable.kill('SIGTERM') }
  if (await executable.exited !== 0) throw new Error('The executable did not stop cleanly')
  console.log('PASS: the installed command compiles an app into an executable')
}
const temp = await mkdtemp(join(tmpdir(), 'monoripper-package-'))
let lean: string | undefined
try {
  await run([process.execPath, 'run', 'build'], project)
  await run([process.execPath, 'pm', 'pack', '--ignore-scripts', '--filename', join(temp, 'monoripper.tgz')], project)
  const listing = Bun.spawn(['tar', '-tzf', join(temp, 'monoripper.tgz')], { stdout: 'pipe', stderr: 'inherit' })
  const files = (await new Response(listing.stdout).text()).trim().split('\n')
  if (await listing.exited !== 0 || !files.length) throw new Error('Cannot inspect package archive')
  const rootFiles = ['package/package.json', 'package/README.md', 'package/CHANGELOG.md', 'package/LICENSE']
  if (files.some(file => !rootFiles.includes(file) && !file.startsWith('package/dist/'))) throw new Error('Unexpected source/fixture/config file in package')
  if (!files.includes('package/LICENSE')) throw new Error('MIT license missing from package')
  await writeFile(join(temp, 'package.json'), JSON.stringify({ type: 'module', dependencies: { monoripper: './monoripper.tgz', elysia: '1.4.30', typescript: '5.9.3', '@types/bun': '1.3.13' } }))
  await run([process.execPath, 'install', '--ignore-scripts'], temp)
  if (await Bun.file(join(temp, 'node_modules/embedded-postgres/package.json')).exists()) throw new Error('Test database leaked into consumer runtime dependencies')
  await writeFile(join(temp, 'context.ts'), `
import {defineContext} from 'monoripper'
export default defineContext({create:({app})=>app.get('/status',()=>({pid:process.pid}))})
`)
  await writeFile(join(temp, 'smoke.ts'), `
import {strict as assert} from 'node:assert'
import {defineApp,monoripper,checkApp,connectControl} from 'monoripper'
const app=defineApp({project:'consumer',contexts:{api:{entry:'./context.ts',owns:[{method:'GET',path:'/status'}]}}})
assert.deepEqual(checkApp(app,{root:import.meta.dir}),[])
process.env.CONSUMER_CONTROL_TOKEN=crypto.randomUUID()+crypto.randomUUID()
const runtime=await monoripper.serve({app,root:import.meta.dir,initial:{api:{replicas:1}},http:{port:0},dataDir:'./state',control:{port:0,tokenEnv:'CONSUMER_CONTROL_TOKEN'}})
const client=await connectControl({address:runtime.controlAddress,token:process.env.CONSUMER_CONTROL_TOKEN,project:'consumer'})
try {
 const response=await fetch(new URL('/status',runtime.url))
 assert.equal(response.status,200)
 assert.notEqual((await response.json()).pid,process.pid)
 const operation=await client.setContext({context:'api',replicas:2,requestId:'package-scale',expectedRevision:(await client.getStatus()).revision})
 assert.equal((await client.waitOperation(operation.id)).phase,'succeeded')
 assert.equal((await client.getStatus()).contexts[0].readyReplicas,2)
} finally {client.close();await runtime.stop()}
console.log('PASS: installed npm archive starts its bundled worker outside the source checkout')
`)
  await run([process.execPath, 'smoke.ts'], temp)
  await writeFile(join(temp, 'app.ts'), `import {defineApp} from 'monoripper'
export default defineApp({project:'consumer',contexts:{api:{entry:'./context.ts',owns:[{method:'GET',path:'/status'}]}}})
`)
  await writeFile(join(temp, 'release-smoke.ts'), `
import {strict as assert} from 'node:assert'
import {rm} from 'node:fs/promises'
import {monoripper,pack} from 'monoripper'
const built=await pack({app:'./app.ts',out:'./release.tar.gz',label:'smoke'})
assert.match(built.digest,/^sha256:[a-f0-9]{64}$/)
await rm('./context.ts')
const runtime=await monoripper.serve({release:'./release.tar.gz',root:import.meta.dir,initial:{api:{replicas:1}},http:{port:0},dataDir:'./release-state'})
try {
 const response=await fetch(new URL('/status',runtime.url))
 assert.equal(response.status,200)
 assert.equal(runtime.getStatus().contexts[0].release,built.digest)
} finally {await runtime.stop()}
console.log('PASS: installed package packs a release and serves it without the source module')
`)
  await run([process.execPath, 'release-smoke.ts'], temp)
  await compile(temp, `
import {connectControl,defineApp,defineConfig,defineContext,monoripper,MonoripperError,type ControlClient,type Runtime} from 'monoripper'
export const app=defineApp({project:'consumer',contexts:{api:{entry:'./context.ts',owns:[{method:'GET',path:'/status'}]}}})
export const served=defineContext({create:({serve})=>serve({routes:{'/a/:id':{GET:request=>new Response(request.params.id)}}})})
export const elysia=defineContext({create:({app})=>app.get('/status',()=>'ok')})
export const config=defineConfig({app:'./app.ts',initial:{api:{replicas:1}}})
export async function start():Promise<Runtime>{const client:ControlClient=await connectControl({address:'',token:'',project:''});client.close();return monoripper.serve({app,initial:{}})}
// @ts-expect-error Declarations that fail to resolve would turn this into any.
export const wrong:number=new MonoripperError('CODE','message').code
`)
  // Last, because release-smoke removes the source module it proves is unused.
  await writeFile(join(temp, 'context.ts'), `import {defineContext} from 'monoripper'\nexport default defineContext({create:({app})=>app.get('/status',()=>({pid:process.pid}))})\n`)
  await cli(temp)

  // Elysia is an optional peer: a consumer that only uses serve() installs and runs without it.
  // Outside temp, so packages installed by the consumer above cannot resolve from a parent node_modules.
  lean = await mkdtemp(join(tmpdir(), 'monoripper-lean-'))
  await writeFile(join(lean, 'package.json'), JSON.stringify({ type: 'module', dependencies: { monoripper: join(temp, 'monoripper.tgz') } }))
  await run([process.execPath, 'install', '--ignore-scripts'], lean)
  // The published package has no runtime dependencies; optional peers (elysia, typescript) stay out unless the consumer adds them.
  const installed = (await readdir(join(lean, 'node_modules'))).filter(name => !name.startsWith('.'))
  if (installed.join() !== 'monoripper') throw new Error(`Consumer without peers installed more than monoripper: ${installed.join(', ')}`)
  await writeFile(join(lean, 'context.ts'), `
import {defineContext} from 'monoripper'
export default defineContext({create:({serve})=>serve({routes:{'/status':{GET:()=>Response.json({pid:process.pid})}}})})
`)
  await writeFile(join(lean, 'app.ts'), `import {defineApp} from 'monoripper'
export default defineApp({project:'lean',contexts:{api:{entry:'./context.ts',owns:[{method:'GET',path:'/status'}]}}})
`)
  await writeFile(join(lean, 'smoke.ts'), `
import {strict as assert} from 'node:assert'
import {checkApp,monoripper,pack} from 'monoripper'
import app from './app.ts'
assert.throws(()=>checkApp(app,{root:import.meta.dir}),{code:'MISSING_DEPENDENCY'})
await assert.rejects(pack({app:'./app.ts',out:'./release.tar.gz'}),{code:'MISSING_DEPENDENCY'})
const source=await monoripper.serve({app,root:import.meta.dir,initial:{api:{replicas:1}},http:{port:0},dataDir:'./state'})
try {
 const response=await fetch(new URL('/status',source.url))
 assert.equal(response.status,200)
 assert.notEqual((await response.json()).pid,process.pid)
} finally {await source.stop()}
console.log('PASS: a consumer without peers serves a Bun.serve context; check and pack ask for typescript')
`)
  await run([process.execPath, 'smoke.ts'], lean)
  // Building releases is a development task: adding typescript as a devDependency enables check and pack.
  await writeFile(join(lean, 'package.json'), JSON.stringify({ type: 'module', dependencies: { monoripper: join(temp, 'monoripper.tgz') }, devDependencies: { typescript: '5.9.3', '@types/bun': '1.3.13' } }))
  await run([process.execPath, 'install', '--ignore-scripts'], lean)
  await writeFile(join(lean, 'release-smoke.ts'), `
import {strict as assert} from 'node:assert'
import {rm} from 'node:fs/promises'
import {checkApp,monoripper,pack} from 'monoripper'
import app from './app.ts'
assert.deepEqual(checkApp(app,{root:import.meta.dir}),[])
const built=await pack({app:'./app.ts',out:'./release.tar.gz'})
await rm('./context.ts')
const runtime=await monoripper.serve({release:'./release.tar.gz',root:import.meta.dir,initial:{api:{replicas:1}},http:{port:0},dataDir:'./release-state'})
try {
 assert.equal((await fetch(new URL('/status',runtime.url))).status,200)
 assert.equal(runtime.getStatus().contexts[0].release,built.digest)
} finally {await runtime.stop()}
console.log('PASS: a consumer without Elysia packs a Bun.serve context with typescript and serves the release')
`)
  await run([process.execPath, 'release-smoke.ts'], lean)
  await compile(lean, `
import {defineContext,MonoripperError} from 'monoripper'
export default defineContext({create:({serve})=>serve({fetch:request=>new Response(request.url)})})
// @ts-expect-error Declarations that fail to resolve would turn this into any.
export const wrong:number=new MonoripperError('CODE','message').code
`)
  await writeFile(join(lean, 'context.ts'), `import {defineContext} from 'monoripper'\nexport default defineContext({create:({serve})=>serve({routes:{'/status':{GET:()=>new Response('ok')}}})})\n`)
  await cli(lean)
} finally {
  await rm(temp, { recursive: true, force: true })
  if (lean) await rm(lean, { recursive: true, force: true })
}
