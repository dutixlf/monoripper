import type ts from 'typescript'
import { createRequire, isBuiltin } from 'node:module'
import { dirname, extname, relative, resolve, sep } from 'node:path'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { type AppDefinition, MonoripperError } from './definitions'
import { validateApp } from './ownership'

export interface ImportDiagnostic { code: string; file: string; line: number; column: number; message: string }
const canonical = (file: string) => { try { return realpathSync(file) } catch { return resolve(file) } }
const within = (file: string, root: string) => file === root || (!relative(root, file).startsWith('..' + sep) && !relative(root, file).startsWith(sep) && relative(root, file) !== '..')

const code = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']
const declaration = /\.d\.([mc]?)ts$/

const loadPackage = createRequire(import.meta.url)

/** TypeScript is an optional peer: only the import check needs it. */
function loadTypeScript(): typeof import('typescript') {
  try { loadPackage.resolve('typescript') } catch {
    throw new MonoripperError('MISSING_DEPENDENCY', 'checkApp needs the typescript package; add it to your dependencies (tested with 5.9.3)')
  }
  return loadPackage('typescript')
}

/** Static import analysis. Never imports or evaluates application modules. */
export function checkApp(app: AppDefinition, settings: { root?: string } = {}): ImportDiagnostic[] {
  const ts = loadTypeScript()
  validateApp(app)
  const root = resolve(settings.root ?? process.cwd())
  const diagnostics: ImportDiagnostic[] = []
  interface Resolution { options: ts.CompilerOptions; cache: ts.ModuleResolutionCache }
  const resolutions = new Map<string | undefined, Resolution>()
  const configs = new Map<string, string | undefined>()
  /** Like Bun, every module uses the nearest tsconfig.json above it, unless the app names one for all. */
  function resolutionFor(directory: string): Resolution {
    if (!configs.has(directory)) configs.set(directory, app.tsconfig ? resolve(root, app.tsconfig) : ts.findConfigFile(directory, ts.sys.fileExists))
    const config = configs.get(directory)
    const known = resolutions.get(config)
    if (known) return known
    let options: ts.CompilerOptions = {}
    if (config) {
      const loaded = ts.readConfigFile(config, ts.sys.readFile)
      const parsed = ts.parseJsonConfigFileContent(loaded.config ?? {}, { ...ts.sys, readDirectory: () => [] }, dirname(config))
      const errors = [...(loaded.error ? [loaded.error] : []), ...parsed.errors].filter(error => error.code !== 18003) // include/files do not matter here.
      // Problems in a nested config surface as unresolved imports of the modules that use it.
      if (errors.length && directory === root) throw new MonoripperError('INVALID_TSCONFIG', errors.map(error => ts.flattenDiagnosticMessageText(error.messageText, '\n')).join('\n'))
      options = parsed.options
    }
    // Bun runs the code, so its resolution rules apply whatever the project sets for tsc.
    options = { ...options, moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, allowJs: true, resolveJsonModule: true,
      customConditions: [...(options.customConditions ?? []), 'bun'] }
    const created = { options, cache: ts.createModuleResolutionCache(root, value => value, options) }
    resolutions.set(config, created)
    return created
  }
  resolutionFor(root)
  const entries = Object.entries(app.contexts).map(([name, context]) => ({
    name, file: canonical(resolve(root, context.entry)), configuredRoot: context.root,
  }))
  const boundaries = entries.map(entry => ({
    name: entry.name,
    root: canonical(entry.configuredRoot ? resolve(root, entry.configuredRoot)
      : entries.some(other => other.name !== entry.name && dirname(other.file) === dirname(entry.file)) ? entry.file : dirname(entry.file)),
  }))
  for (const entry of entries) {
    if (!within(entry.file, boundaries.find(boundary => boundary.name === entry.name)!.root)) {
      throw new MonoripperError('INVALID_CONFIG', `Context ${entry.name} entry is outside its root`)
    }
  }
  for (let i = 0; i < boundaries.length; i++) for (let j = i + 1; j < boundaries.length; j++) {
    if (within(boundaries[i]!.root, boundaries[j]!.root) || within(boundaries[j]!.root, boundaries[i]!.root)) {
      throw new MonoripperError('INVALID_CONFIG', 'Context import roots overlap; set non-overlapping context.root directories')
    }
  }
  const owner = (file: string) => boundaries.find(boundary => within(file, boundary.root))?.name
  const visited = new Set<string>()
  const sdkDirectory = dirname(fileURLToPath(import.meta.url))
  /** TypeScript prefers `x.d.ts` over `x.js` beside it; the imports that run are in the JavaScript file. */
  function implementation(file: string): string {
    if (!declaration.test(file)) return file
    const base = file.replace(declaration, ''), kind = declaration.exec(file)![1]
    return (kind ? [`.${kind}js`] : ['.js', '.jsx']).map(extension => base + extension).find(ts.sys.fileExists) ?? file
  }
  /** Non-code files (imported with a file or text loader) are leaves, still subject to boundaries. */
  function asset(specifier: string, directory: string): string | undefined {
    if (!extname(specifier) || code.includes(extname(specifier))) return undefined
    let file: string
    try { file = Bun.resolveSync(specifier, directory) } catch { return undefined }
    // Without a node_modules directory Bun may answer from its global install cache; the bundler would not.
    return within(canonical(file), canonical(root)) || /^\.{1,2}\//.test(specifier) || file.includes(sep + 'node_modules' + sep) ? file : undefined
  }
  function scan(file: string) {
    file = canonical(file)
    if (visited.has(file)) return
    visited.add(file)
    const text = ts.sys.readFile(file)
    if (text === undefined) {
      diagnostics.push({ code: 'UNRESOLVED_IMPORT', file, line: 1, column: 1, message: 'Cannot read module' })
      return
    }
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const report = (node: ts.Node, code: string, message: string) => {
      const position = source.getLineAndCharacterOfPosition(node.getStart(source))
      diagnostics.push({ code, file, line: position.line + 1, column: position.character + 1, message })
    }
    function dependency(node: ts.Node, expression: ts.Node | undefined, mode?: ts.ResolutionMode) {
      if (!expression || (!ts.isStringLiteralLike(expression))) {
        report(node, 'UNSUPPORTED_DYNAMIC_IMPORT', 'Use a literal module specifier; computed imports cannot be checked')
        return
      }
      const specifier = expression.text
      if (isBuiltin(specifier) || specifier === 'bun' || specifier.startsWith('bun:')) return
      const { options, cache } = resolutionFor(dirname(file))
      const found = ts.resolveModuleName(specifier, file, options, ts.sys, cache, undefined, mode).resolvedModule?.resolvedFileName
      const resolvedFile = found ? implementation(found) : asset(specifier, dirname(file))
      if (!resolvedFile) {
        report(node, 'UNRESOLVED_IMPORT', `Cannot resolve ${specifier}`)
        return
      }
      const target = canonical(resolvedFile)
      // External packages are libraries, not application context roots. SDK source
      // imports in development fixtures are equivalent to importing published monoripper.
      if (target.includes(sep + 'node_modules' + sep) || (within(target, sdkDirectory) && owner(target) === undefined)) return
      const from = owner(file)
      const to = owner(target)
      if (to !== undefined && from !== to) report(node, 'IMPORT_BOUNDARY_VIOLATION', `${from ?? 'shared'} cannot import ${to}: ${specifier}; move shared logic into a shared module`)
      if (!declaration.test(target) && code.includes(extname(target))) scan(target)
    }
    function visit(node: ts.Node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) dependency(node, node.moduleSpecifier)
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        dependency(node, node.moduleReference.expression)
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        dependency(node, node.argument.literal)
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        dependency(node, node.arguments[0])
      } else if (ts.isCallExpression(node) && ['require', 'module.require', 'import.meta.require'].includes(node.expression.getText(source))) {
        dependency(node, node.arguments[0], ts.ModuleKind.CommonJS)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  for (const entry of entries) scan(entry.file)
  for (const descriptor of Object.values(app.resources ?? {})) scan(resolve(root, descriptor.entry))
  return diagnostics
}
