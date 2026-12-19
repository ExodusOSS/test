import assert from 'node:assert/strict'
import fsPromises, { readFile, writeFile, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { basename, dirname, extname, resolve, join, relative } from 'node:path'
import nodeModule, { createRequire } from 'node:module'
import { randomUUID as uuid, randomBytes } from 'node:crypto'
import * as esbuild from 'esbuild'

const require = createRequire(import.meta.url)
const resolveRequire = (query) => require.resolve(query)
const cjsMockRegex = /\.exodus-test-mock\.cjs$/
const cjsMockFallback = `throw new Error('Mocking loaded ESM modules in not possible in bundles')`
let resolveSrc, globLib

const packageJSONs = new Map()
const reactNativeMaps = new Map()
const reactNativeResolves = new Map()

function findPackageJSON(file) {
  if (packageJSONs.has(file)) return packageJSONs.get(file)

  assert.equal(resolve(file), file) // must be absolute and not end with a '/'

  if (nodeModule.findPackageJSON) {
    const res = nodeModule.findPackageJSON(pathToFileURL(file)) ?? null
    packageJSONs.set(file, res)
    return res
  }

  // does not go into /package.json if file is a dir
  for (let dir = dirname(file); dir; ) {
    const res = join(dir, 'package.json')
    if (existsSync(res)) {
      packageJSONs.set(file, res)
      return res
    }

    const parent = dirname(dir)
    if (!parent || parent === dir) break
    dir = parent
  }

  packageJSONs.set(file, null)
  return null
}

async function mapReactNative(context) {
  const pkg = findPackageJSON(context)
  if (!pkg) return [null]
  if (reactNativeMaps.has(pkg)) return reactNativeMaps.get(pkg)
  const { browser, 'react-native': rn } = JSON.parse(await readFile(pkg, 'utf8'))
  const res = { map: null, main: null, dir: dirname(pkg) }

  // Do not return pkg["main"] string as it's already resolved by esbuild, no need to overwrite, also pkg["main"] shouldn't be a map
  for (const prop of [browser, rn]) {
    if (!prop) continue
    if (typeof prop === 'string') {
      res.main = prop
    } else {
      res.map = { ...res.map, ...prop }
    }
  }

  reactNativeMaps.set(pkg, res)
  return res
}

const emptyToUndefined = (x) => (x.length > 0 ? x : undefined) // optimize out define if there are none
const readSnapshots = async (files, resolvers) => {
  const snapshots = []
  for (const file of files) {
    for (const resolver of resolvers) {
      const snapshotFile = join(...resolver(dirname(file), basename(file)))
      try {
        snapshots.push([snapshotFile, await readFile(snapshotFile, 'utf8')])
      } catch (e) {
        if (e.code !== 'ENOENT') throw e
      }
    }
  }

  return snapshots
}

const formatMessages = (list, kind) => {
  const clean = ({ location, notes, ...x }) =>
    x.pluginName === 'exodus-test.bundle' ? x : { location, notes, ...x }
  const formatOpts = { color: process.stdout.hasColors?.(), terminalWidth: process.stdout.columns }
  return esbuild.formatMessages(list.map(clean), { kind, ...formatOpts })
}

const stringify = (x) => ([undefined, null].includes(x) ? `${x}` : JSON.stringify(x))
const loadPipeline = [
  function (source, filepath) {
    let res = source
      .replace(/\bimport\.meta\.url\b/g, JSON.stringify(pathToFileURL(filepath)))
      .replace(/\b(__dirname|import\.meta\.dirname)\b/g, JSON.stringify(dirname(filepath)))
      .replace(/\b(__filename|import\.meta\.filename)\b/g, JSON.stringify(filepath))

    if (options.platform === 'engine262') {
      if (filepath.endsWith('/node_modules/chalk/source/templates.js')) {
        // It has an invalid regex on which engine262 fails
        res = res.replace(
          'const ESCAPE_REGEX = /\\\\(u(?:[a-f\\d]{4}|{[a-f\\d]{1,6}})|x[a-f\\d]{2}|.)|([^\\\\])/gi;',
          'const ESCAPE_REGEX = /\\\\(u(?:[a-f\\d]{4}|\\{[a-f\\d]{1,6}\\})|x[a-f\\d]{2}|.)|([^\\\\])/giu;'
        )
      } else if (filepath.endsWith('/node_modules/qs/lib/parse.js')) {
        res = res.replace('var brackets = /(\\[[^[\\]]*])/;', 'var brackets = /(\\[[^[\\]]*\\])/;')
        res = res.replace('var child = /(\\[[^[\\]]*])/g;', 'var child = /(\\[[^[\\]]*\\])/g;')
      } else if (filepath.endsWith('/node_modules/url/url.js')) {
        // .substr is not part of the main ECMA-262 spec
        // We need this module for pathToFileURL
        res = res.replace('&& protocol.substr(-1) !==', '&& protocol[protocol.length - 1] !==')
        res = res.replace('= rest.substr(proto.length);', '= rest.substring(proto.length);')
        res = res.replace('= rest.substr(2);', '= rest.substring(2);')
        res = res.replace('= rest.substr(0, 2) ===', '= rest.substring(0, 2) ===')
      } else if (filepath.endsWith('/node_modules/buffer/index.js')) {
        res = res.replace('.substr(i * 2, 2)', '.substring(i * 2, i * 2 + 2)')
      }
    } else if (options.platform === 'nova') {
      if (filepath.endsWith('/node_modules/get-intrinsic/index.js')) {
        // See https://github.com/trynova/nova/issues/933. Hacky, but should cover usage
        res = res.replace(
          String.raw`/[^%.[\]]+|\[(?:(-?\d+(?:\.\d+)?)|(["'])((?:(?!\2)[^\\]|\\.)*?)\2)\]|(?=(?:\.|\[\])(?:\.|\[\]|%$))/`,
          String.raw`/[^%.\[\]]+|\[(?:(-?\d+(?:\.\d+)?)|(["'])((?:[^\\"']|\\.)*?)["'])\]/`
        )
      } else if (filepath.endsWith('node_modules/pretty-format/build/index.js')) {
        // https://github.com/trynova/nova/issues/933
        res = res.replace('/[$()*+.?[\\\\\\]^{|}]/g', '/[$()*+.?\\[\\\\\\]^{|}]/g')
      }
    }

    // Unneded polyfills
    for (const [a, b] of Object.entries({
      'is-nan': 'Number.isNaN', // https://www.npmjs.com/package/is-nan description: ES2015-compliant shim for Number.isNaN
      'is-nan/polyfill': '() => Number.isNaN',
      'object.assign': 'Object.assign',
      'object.assign/polyfill': '() => Object.assign',
      'object-is': 'Object.is',
      'object-is/polyfill': '() => Object.is',
      hasown: 'Object.hasOwn',
      gopd: 'Object.getOwnPropertyDescriptor',
      'has-property-descriptors': '() => true',
      'has-symbols': '() => true',
      'has-symbols/shams': '() => true',
      'has-tostringtag': "() => typeof Symbol.toStringTag === 'symbol'",
      'has-tostringtag/shams': '() => !!Symbol.toStringTag',
      'es-define-property': 'Object.defineProperty',
      'es-errors': 'Error',
      'es-errors/eval': 'EvalError',
      'es-errors/range': 'RangeError',
      'es-errors/ref': 'ReferenceError',
      'es-errors/syntax': 'SyntaxError',
      'es-errors/type': 'TypeError',
      'es-errors/uri': 'URIError',
    })) {
      res = res.replaceAll(`require('${a}')`, `(${b})`).replaceAll(`require("${a}")`, `(${b})`) // Assumes well-formed names/code
    }

    return res
  },
]

const options = {}

// With --rn, @preventive/rn's Metro loader resolves imports for the platform as Metro does, and loads the
// project's files as Metro's transformer does: its Babel config run, Flow stripped, JSX, assets as modules
let metro
const metroLoaders = new Map() // the esbuild loader of each file the Metro loader made
// The tests and what they import, as Metro resolves it: test-bundler's own files, its aliases (test APIs, Node.js
// polyfills) and what they import keep the usual resolution and loading, so the app's Babel config skips them
const metroFiles = new Set()
const viaMetro = (args) => {
  const found = metro.resolve(args)
  if (found && !found.namespace) metroFiles.add(found.path)
  return found
}

const loaderOf = (filepath) =>
  metroLoaders.get(filepath) ?? extname(filepath).replace(/^\.[cm]?/, '')

export const init = async ({
  platform,
  jest,
  flow,
  rn,
  target,
  jestConfig,
  outdir,
  entropySize,
}) => {
  Object.assign(options, { platform, jest, flow, rn, target, jestConfig, outdir, entropySize })

  if (options.rn) {
    let createMetroLoader
    try {
      ;({ createMetroLoader } = await import('@preventive/rn/metro-loader.js'))
    } catch (cause) {
      if (cause.code !== 'ERR_MODULE_NOT_FOUND') throw cause
      throw new Error('--rn requires @preventive/rn to be installed', { cause })
    }

    // A dev build, as React Native's Jest preset sets __DEV__; options.rn is the platform, e.g. ios
    metro = createMetroLoader({
      projectRoot: process.cwd(),
      platform: options.rn,
      esbuild,
      dev: true,
    })
  } else if (options.flow) {
    const { default: flowRemoveTypes } = await import('flow-remove-types')
    loadPipeline.unshift((source) => flowRemoveTypes(source, { pretty: true }).toString())
  }

  if (options.platform === 'hermes') {
    const babel = await import('./babel-worker.cjs')
    loadPipeline.push(async (source, filepath) => {
      const loader = loaderOf(filepath)
      assert(['js', 'ts', 'jsx', 'tsx'].includes(loader))
      try {
        const { code, warnings } = await esbuild.transform(source, {
          sourcemap: 'inline',
          sourcefile: filepath,
          loader,
          tsconfigRaw: metro?.tsconfigRaw,
          supported: {
            'class-field': false,
            'class-private-accessor': false,
            'class-private-brand-check': false,
            'class-private-field': false,
            'class-private-method': false,
            'class-private-static-accessor': false,
            'class-private-static-field': false,
            'class-private-static-method': false,
            'class-static-blocks': false,
            'class-static-field': false,
            'import-attributes': false,
            using: false,
          },
        })
        if (warnings.length > 0) console.log(...(await formatMessages(warnings, 'warning')))
        source = code
      } catch (e) {
        console.log(...(await formatMessages(e.errors, 'error')))
        throw new Error('Transform failed', { cause: e })
      }

      const result = await babel.transformAsync(source, {
        compact: false,
        babelrc: false,
        configFile: false,
        plugins: ['@babel/plugin-transform-block-scoping', '@babel/plugin-transform-classes'],
      })
      return result.code
    })
  }
}

async function glob(patterns, { exclude, cwd }) {
  if (!globLib) globLib = await import(pathToFileURL(resolveSrc('glob.cjs')))
  if (globLib.glob) return globLib.glob(patterns, { exclude, cwd }) // always set for now, could be separated further
  return Array.fromAsync(fsPromises.glob(patterns, { exclude, cwd }))
}

export const setResolver = (resolver) => {
  resolveSrc = resolver
}

const getPackageFiles = async (dir) => {
  // Returns an empty list on errors
  let patterns
  try {
    patterns = JSON.parse(await readFile(resolve(dir, 'package.json'), 'utf8')).files
  } catch {}

  if (!patterns) {
    const parent = dirname(dir)
    if (parent !== dir) return getPackageFiles(parent)
    return []
  }

  // Hack for now, TODO: fix this
  const expanded = patterns.flatMap((x) => (x.includes('.') ? [x] : [x, `${x}/**/*`]))
  const files = await glob(expanded, { exclude: ['**/node_modules'], cwd: dir })
  return files.map((file) => resolve(dir, file)) // absolute
}

const loadCache = new Map()
const loadSourceFileBase = async (filepath, read) => {
  if (!loadCache.has(filepath)) {
    const load = async () => {
      let contents = await (read ? read() : readFile(filepath.replace(cjsMockRegex, ''), 'utf8'))
      for (const transform of loadPipeline) contents = await transform(contents, filepath)
      return contents
    }

    loadCache.set(filepath, load())
  }

  return loadCache.get(filepath)
}

export const build = async (...files) => {
  const envOverride = { FORCE_COLOR: '0', NO_COLOR: '1' }
  const getEnv = (key) => (Object.hasOwn(envOverride, key) ? envOverride[key] : process.env[key]) // We know key is safe as it comes from regex below
  const specificLoadPipeline = [
    // Not a property of another object, e.g. global.process.env.NODE_ENV in react-native's setUpGlobals.js
    (src) =>
      src.replace(/(?<![.$])\bprocess\.env\.([A-Z0-9_]+)\b/gu, (_, x) => stringify(getEnv(x))),
  ]
  const loadSourceFile = async (filepath, read) => {
    let contents = await loadSourceFileBase(filepath, read)
    for (const transform of specificLoadPipeline) contents = await transform(contents, filepath)
    return contents
  }

  const input = []
  const importSource = async (file) => input.push(await loadSourceFile(resolveRequire(file)))
  const importFile = (...args) => input.push(`await import(${JSON.stringify(resolve(...args))});`)

  const nodeApisPlatforms = new Set(['node', 'bun', 'electron'])
  const hasNodeApis = nodeApisPlatforms.has(options.platform) && !process.env.EXODUS_TEST_IS_BROWSER
  if (hasNodeApis && ['node', 'electron'].includes(options.platform)) {
    await importSource('./modules/globals.node.cjs')
  } else {
    if (process.env.EXODUS_TEST_IS_BAREBONE) {
      const entropy = randomBytes(options.entropySize ?? 5 * 1024).toString('base64')
      input.push(`globalThis.EXODUS_TEST_CRYPTO_ENTROPY = ${stringify(entropy)};`)
    }

    await importSource('./modules/globals.cjs')
  }

  const haveJestAPIs = { expect: false, exodus: false }
  if (options.jest) {
    const { jestConfig } = options
    const preload = [...(jestConfig.setupFiles || []), ...(jestConfig.setupFilesAfterEnv || [])]
    if (jestConfig.testEnvironment && jestConfig.testEnvironment !== 'node') {
      const { specialEnvironments } = await import(pathToFileURL(resolveSrc('jest.environment.js')))
      assert(Object.hasOwn(specialEnvironments, jestConfig.testEnvironment))
      preload.push(...(specialEnvironments[jestConfig.testEnvironment].dependencies || []))
    }

    if (preload.length === 0) {
      input.push(`globalThis.EXODUS_TEST_PRELOADED = []`)
    } else {
      assert(jestConfig.rootDir)
      const local = createRequire(resolve(jestConfig.rootDir, 'package.json'))
      const w = (f) => `[${stringify(f)}, () => require(${stringify(local.resolve(f))})]`
      input.push(`globalThis.EXODUS_TEST_PRELOADED = [${preload.map((f) => w(f)).join(', ')}]`)
    }

    // copy of loader/jest
    input.push(`await (await import(${stringify(resolveSrc('jest.setup.js'))})).setupJest();`)
  }

  const ignoreFrom = /\/test\/src\/(jest(\.(mock|snapshot))?\.js|engine\.pure\.cjs|expect\.cjs)$/u // rechecked to not use those apis if no outside usage
  specificLoadPipeline.push(async (source, filepath) => {
    if (ignoreFrom.test(filepath.replaceAll('\\', '/'))) return source
    if (!options.jest && !/@(exodus\/test\/jest|jest\/globals)/u.test(source)) return source
    haveJestAPIs.expect ||= /(^|[^#])\bexpect([(.]|$)/mu.test(source)
    haveJestAPIs.exodus ||= /(jest\.exodus|@exodus\/test\/expect|from ['"]vitest['"])/u.test(source)
    return source
  })

  for (const file of files) importFile(file)
  if (metro) for (const file of files) viaMetro({ path: resolve(file), kind: 'entry-point' })

  const filename = files.length === 1 ? `${files[0]}-${uuid().slice(0, 8)}` : `bundle-${uuid()}`
  const outfile = `${join(options.outdir, filename)}.js`
  const EXODUS_TEST_SNAPSHOTS = await readSnapshots(files, [
    (dir, name) => [dir, `${name}.snapshot`], // node:test
    (dir, name) => [dir, '__snapshots__', `${name}.snap`], // jest
  ])
  const EXODUS_TEST_RECORDINGS = await readSnapshots(files, [
    (dir, name) => [dir, '__recordings__', 'fetch', `${name}.json`],
    (dir, name) => [dir, '__recordings__', 'websocket', `${name}.json`],
  ])
  const buildWrap = async (opts) => esbuild.build(opts).catch((err) => err)
  let main = input.join(';\n')
  const exit = `EXODUS_TEST_PROCESS.exitCode = 1; EXODUS_TEST_PROCESS._maybeProcessExitCode();`
  if (process.env.EXODUS_TEST_PLATFORM === 'workerd') {
    main = `globalThis.EXODUS_TEST_LOAD = async () => {\n${main}\n}`
  } else if (process.env.EXODUS_TEST_IS_BAREBONE) {
    main = `try {\n${main}\n} catch (err) { print(err); ${exit} }`
  } else if (process.env.EXODUS_TEST_IS_BROWSER) {
    main = `try {\n${main}\n} catch (err) { console.error(err); ${exit} }`
  }

  const fsfiles = await getPackageFiles(filename ? dirname(resolve(filename)) : process.cwd())
  const fsFilesContents = new Map()
  const fsFilesDirs = new Map()
  const cwd = process.cwd()
  const fixturesRegex = /(fixtures|samples|vectors|wycheproof)/u
  const aggressiveExtensions = /\.(json|txt|hex|wasm)(\.gz)?$/u // These are bundled when just used in path.join and by wildcard from fixtures/
  const fileAllowed = (f) =>
    f && f.startsWith(`${cwd}/`) && resolve(f) === f && /^[a-z0-9@_./-]+$/iu.test(relative(cwd, f))

  const fsFilesAdd = async (file) => {
    if (!fileAllowed(file)) return
    try {
      const data = await readFile(file, 'base64')
      if (fsFilesContents.has(file)) {
        assert(fsFilesContents.get(file) === data)
      } else {
        fsFilesContents.set(file, data)
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
  }

  const fixturesSeen = { fs: false, fixtures: false, bundled: false }
  const fsFilesBundleFixtures = async (reason) => {
    if (fixturesSeen.bundled || !filename) return
    if (reason === 'fs' || reason === 'fixtures') fixturesSeen[reason] = true
    if (!fixturesSeen.fs || !fixturesSeen.fixtures) return
    fixturesSeen.bundled = true
    const dir = dirname(resolve(filename))
    for (const name of await readdir(dir, { recursive: true })) {
      const parent = dirname(name)
      if (!fixturesRegex.test(parent)) continue // relative dir path should look like a fixtures dir

      // Save as directory entry into parent dir
      const subdir = resolve(dir, parent)
      if (fileAllowed(subdir)) {
        if (!fsFilesDirs.has(subdir)) fsFilesDirs.set(subdir, [])
        fsFilesDirs.get(subdir).push(basename(name))
      }

      // Save to files
      const file = resolve(dir, name)
      if (aggressiveExtensions.test(file)) await fsFilesAdd(file)
    }
  }

  specificLoadPipeline.push(async (source, filepath) => {
    for (const m of source.matchAll(/readFileSync\(\s*(?:"([^"\\]+)"|'([^'\\]+)')[),]/gu)) {
      await fsFilesAdd(resolve(m[1] || m[2])) // resolves from cwd
    }

    // E.g. path.join(import.meta.dirname, './fixtures/data.json'), dirname is inlined by loadPipeline already
    const dir = dirname(filepath)
    for (const [, readFileCall, first, secondA, secondB] of source.matchAll(
      /(readFile(?:Sync)?\()?(?:path\.)?join\(\s*("[^"\\]+"),\s*(?:"([^"\\]+)"|'([^'\\]+)')\s*\)/gu
    )) {
      if (first !== JSON.stringify(dir)) continue // only allow files relative to dirname, from loadPipeline
      const file = resolve(dir, secondA || secondB)
      if (readFileCall || aggressiveExtensions.test(file)) await fsFilesAdd(file) // only bundle bare path.join for specific extensions used as test fixtures
    }

    // Both conditions should happen for deep fixtures inclusion
    if (/(readdir|readFile|exists)Sync/u.test(source)) await fsFilesBundleFixtures('fs')
    if (fixturesRegex.test(source)) await fsFilesBundleFixtures('fixtures')

    // Resolve require.resolve and bundle those files for fixture or json extensions (e.g. package.json)
    let filepathRequire
    const toAdd = []
    const res = source.replace(
      /\b(require|import\.meta)\.resolve\(\s*(?:"([^"\\]+)"|'([^'\\]+)')\s*\)/gu,
      (orig, cause, a, b) => {
        if (!filepathRequire) filepathRequire = createRequire(filepath)
        try {
          const file = filepathRequire.resolve(a || b)
          if (aggressiveExtensions.test(file)) toAdd.push(file) // load resolved files for specific extensions
          if (cause === 'require') return `(${stringify(file)})`
          // Do not replace import.meta.resolve for non-fixture extensions, might cause misresolutions
          return aggressiveExtensions.test(file) ? `(${stringify(pathToFileURL(file))})` : orig
        } catch {
          return orig
        }
      }
    )

    for (const file of toAdd) await fsFilesAdd(file)

    return res
  })

  if (files.length === 1) {
    const main = resolve(files[0])
    specificLoadPipeline.push((source, filepath) => {
      return source.replaceAll('(require.main === module)', `(${filepath === main})`)
    })
  }

  const api = (f) => resolveRequire(`./modules/${f}`)
  const nodeUnprefixed = {
    assert: dirname(dirname(resolveRequire('assert/'))),
    'assert/strict': api('assert-strict.cjs'),
    buffer: hasNodeApis ? api('node-buffer.cjs') : dirname(resolveRequire('buffer/')),
    child_process: api('child_process.cjs'),
    constants: resolveRequire('constants-browserify'),
    cluster: api('cluster.cjs'),
    events: dirname(resolveRequire('events/')),
    fs: api('fs.cjs'),
    'fs/promises': api('fs-promises.cjs'),
    http: api('http.cjs'),
    https: api('https.cjs'),
    module: api('module.cjs'),
    os: resolveRequire('os-browserify/browser.js'), // 'main' entry point is noop, we want browser entry
    path: resolveRequire('path-browserify'),
    querystring: resolveRequire('querystring-es3'),
    stream: resolveRequire('stream-browserify'),
    timers: resolveRequire('timers-browserify'),
    tty: api('tty.cjs'),
    url: api('url.cjs'),
    util: api('util.cjs'),
    zlib: resolveRequire('browserify-zlib'),
  }

  try {
    if (require.resolve('crypto-browserify')) nodeUnprefixed.crypto = api('crypto.cjs')
  } catch {}

  let wrapFiles = stringify
  if (options.platform === 'xs') {
    const maxXS = 64 * 1024 // XS has max literal string length at 64 KiB, including quotes and escapes
    const wrap = (s) => {
      if (s.length <= maxXS) return s
      const res = []
      for (let raw = JSON.parse(s); raw.length > 0; raw = raw.slice(maxXS / 2)) {
        res.push(raw.slice(0, maxXS / 2)) // have to use half to account for escapes
      }

      return JSON.stringify(res)
    }

    wrapFiles = (x) =>
      [undefined, null].includes(x)
        ? `${x}`
        : JSON.stringify(x, null, 1).replaceAll(/^ *(".+")(,?)$/gmu, (_, s, c) => `${wrap(s)}${c}`)
  }

  const conditions = [] // 'require' and 'import' are built-in
  const mainFields = ['module', 'main']
  if (process.env.EXODUS_TEST_IS_BROWSER) {
    // browsers, electron renderer, servo
    conditions.push('browser')
    mainFields.unshift('browser')
  } else if (process.env.EXODUS_TEST_IS_BAREBONE) {
    conditions.push('react-native') // does not set browser, see https://metrobundler.dev/docs/configuration/#unstable_conditionnames-experimental
    // FIXME: mainFields = react-native is unsupported by esbuild: https://github.com/evanw/esbuild/issues/4427
    // To not follow just browser here, we resolve that manually in onResolve plugin
    // mainFields.unshift('react-native', 'browser') // https://metrobundler.dev/docs/configuration/#resolvermainfields
  } else {
    // TODO: sort out deno:bundle, node:bundle, workerd:bundle etc
    mainFields.unshift('browser') // FIXME: Removing 'browser' breaks some pkgs
    if (process.env.EXODUS_TEST_PLATFORM === 'workerd') conditions.push('workerd')
  }

  const config = {
    logLevel: 'silent',
    stdin: {
      contents: `(async function () {\n${main}\n})()`,
      resolveDir: dirname(fileURLToPath(import.meta.url)),
    },
    bundle: true,
    outdir: options.outdir,
    entryNames: filename,
    platform: process.env.EXODUS_TEST_IS_BROWSER ? 'browser' : 'neutral',
    conditions,
    mainFields,
    define: {
      'process.browser': stringify(true),
      'process.emitWarning': 'undefined',
      'process.stderr': 'undefined',
      'process.stdout': 'undefined',
      'process.type': 'undefined',
      'process.platform': 'undefined',
      'process.version': stringify('v22.15.0'), // shouldn't depend on currently used Node.js version
      'process.versions.node': stringify('22.15.0'), // see line above
      EXODUS_TEST_PROCESS_CWD: stringify(process.cwd()),
      EXODUS_TEST_FILES: stringify(files.map((f) => [dirname(f), basename(f)])),
      EXODUS_TEST_SNAPSHOTS: wrapFiles(emptyToUndefined(EXODUS_TEST_SNAPSHOTS)),
      EXODUS_TEST_RECORDINGS: wrapFiles(emptyToUndefined(EXODUS_TEST_RECORDINGS)),
      EXODUS_TEST_FSFILES: stringify(emptyToUndefined(fsfiles)), // TODO: can we safely use relative paths?
      EXODUS_TEST_FSFILES_CONTENTS: wrapFiles(emptyToUndefined([...fsFilesContents.entries()])),
      EXODUS_TEST_FSDIRS: stringify(emptyToUndefined([...fsFilesDirs.entries()])),
      EXODUS_TEST_LOAD_EXPECT: stringify(haveJestAPIs.expect),
      EXODUS_TEST_LOAD_JESTEXODUS: stringify(haveJestAPIs.exodus),
    },
    alias: {
      // Jest, tape and node:test
      '@jest/globals': resolveSrc('jest.js'),
      tape: resolveSrc('tape.cjs'),
      'tape-promise/tape': resolveSrc('tape.cjs'),
      'node:test': resolveSrc('node.js'),
      'micro-should': resolveSrc('jest.js'),
      // For cross-dir usage
      '@exodus/test/jest': resolveSrc('jest.js'),
      '@exodus/test/tape': resolveSrc('tape.cjs'),
      '@exodus/test/node': resolveSrc('node.js'),
      // Inner
      'exodus-test:util-format': api('util-format.cjs'),
      // Node.js (except node:test)
      ...Object.fromEntries(Object.entries(nodeUnprefixed).map(([k, v]) => [`node:${k}`, v])),
      ...nodeUnprefixed,
      // Needed for polyfills but name conflicts with Node.js modules
      'buffer/index.js': resolveRequire('buffer/index.js'),
      'url/url.js': resolveRequire('url/url.js'),
      'util/util.js': resolveRequire('util/util.js'),
      // expect-related deps
      'ansi-styles': api('ansi-styles.cjs'),
      'jest-util': api('jest-util.js'),
      'jest-message-util': api('jest-message-util.js'),
      // unwanted deps
      bindings: api('empty/function-throw.cjs'),
      'node-gyp-build': api('empty/function-throw.cjs'),
      ws: api('ws.cjs'),
    },
    sourcemap:
      options.platform === 'xs' ? false : process.env.EXODUS_TEST_IS_BAREBONE ? 'inline' : 'linked', // FIXME?
    sourcesContent: false,
    keepNames: true,
    format: 'iife',
    target: options.target || `node${process.versions.node}`,
    supported: { bigint: true },
    plugins: [
      {
        name: 'exodus-test.bundle',
        setup({ onResolve, onLoad, resolve: esbuildResolve }) {
          onResolve(
            {
              filter: process.env.EXODUS_TEST_IS_BAREBONE || metro ? /./ : cjsMockRegex,
              namespace: 'file',
            },
            async (args) => {
              let { path, ...opts } = args
              if (shouldInstallMocks && cjsMockRegex.test(path)) return { path, namespace: 'file' }

              if (metro && metroFiles.has(args.importer) && !isAliased(path)) return viaMetro(args)

              // This whole hack is needed because of https://github.com/evanw/esbuild/issues/4427
              if (process.env.EXODUS_TEST_IS_BAREBONE) {
                const key = JSON.stringify(args)
                if (reactNativeResolves.has(key)) return reactNativeResolves.get(key)

                // Modules are mapped pre-resolve against importer
                if (!/^[./]/u.test(path)) {
                  const { map } = await mapReactNative(args.importer)
                  if (map && Object.hasOwn(map, path)) {
                    if (map[path] === false) {
                      // Unsupported, see https://github.com/evanw/esbuild/issues/4426
                      // TODO
                    } else if (typeof map[path] === 'string') {
                      path = map[path]
                    }
                  }
                }

                const r = await esbuildResolve(path, { ...opts, namespace: 'exodus-test.bundle' })

                // Errors can only default to usual resolution to support e.g. optional dynamic require()
                if (!r.path || r.errors.length > 0 || r.warnings.length > 0 || r.external) {
                  reactNativeResolves.set(key, undefined)
                  return
                }

                // Resolved files are mapped post-resolve against their package
                const { map, main, dir } = await mapReactNative(r.path)

                // Only maps the entry point, check if we are using the entry point
                // TODO: also check for dir import to a package.json?
                if (main && !path.includes('/')) r.path = resolve(dir, main)

                // TODO: check if this can conflict with main
                if (map) {
                  for (const [key, value] of Object.entries(map)) {
                    if (!value || typeof value !== 'string') continue // e.g. false
                    if (r.path !== resolve(dir, key)) continue
                    r.path = resolve(dir, value)
                    break
                  }
                }

                reactNativeResolves.set(key, r)
                return r
              }
            }
          )
          if (metro) {
            onResolve({ filter: /./, namespace: 'metro-asset' }, (args) => viaMetro(args))
            onLoad({ filter: /./, namespace: 'metro-asset' }, (args) => metro.load(args))
            onLoad({ filter: /./, namespace: 'metro-empty' }, (args) => metro.load(args))
          }

          onLoad({ filter: /\.[cm]?[jt]sx?$/, namespace: 'file' }, async (args) => {
            let filepath = args.path
            if (metro && metroFiles.has(filepath)) {
              const made = await metro.load(args)
              if (made.errors) return made
              metroLoaders.set(filepath, made.loader)
              return { ...made, contents: await loadSourceFile(filepath, () => made.contents) }
            }

            // Load .native versions where available (past onResolve), unless Metro's resolution already did
            if (process.env.EXODUS_TEST_IS_BAREBONE && !metro) {
              const maybeNative = filepath.replace(/(\.[cm]?[jt]sx?)$/u, '.native$1')
              if (existsSync(maybeNative)) filepath = maybeNative
            }

            const loader = loaderOf(filepath) // TODO: a flag to force jsx/tsx perhaps
            assert(['js', 'ts', 'jsx', 'tsx'].includes(loader))

            return { contents: await loadSourceFile(filepath), loader }
          })
        },
      },
    ],
  }
  const isAliased = (path) =>
    Object.keys(config.alias).some((k) => path === k || path.startsWith(`${k}/`))

  // eslint-disable-next-line unicorn/prefer-switch
  if (options.platform === 'hermes') {
    Object.assign(config.supported, {
      arrow: false,
      class: false, // we get a safeguard check this way that it's not used
      'async-generator': false,
      'const-and-let': false, // have to explicitly set for esbuild to not emit that in helpers, also to get a safeguard check
      'for-await': false,
    })
  } else if (options.platform === 'shermes') {
    Object.assign(config.supported, { 'async-generator': false, 'for-await': false })
  } else if (options.platform === 'jerryscript') {
    config.supported['class-private-field'] = false
    // config.minify = true // breaks on SyntaxError, FIXME
  }

  let shouldInstallMocks = false
  const mocked = new Set()
  specificLoadPipeline.push(async (source, filepath) => {
    if (shouldInstallMocks) {
      if (cjsMockRegex.test(filepath)) return cjsMockFallback
      if (mocked.has(filepath) && !filepath.endsWith('.cjs') && /^export\b/mu.test(source)) {
        const mock = stringify(`${filepath}.exodus-test-mock.cjs`)
        const def = 'x.__esModule ? x.default : (x.default ?? x)'
        return `export * from ${mock}\nvar x = require(${mock})\nexport default ${def}`
      }
    }

    // 'await import' is replaced only in files with mocks (likely toplevel there)
    // Otherwise we don't patch module system at all
    if (!/jest\.(mock|doMock|setMock)\(/u.test(source)) return source
    assert(!filepath.replaceAll('\\', '/').endsWith('/src/jest.mock.js')) // should never trigger this
    shouldInstallMocks = true
    const filepathRequire = createRequire(filepath)
    return source
      .replaceAll(/\bawait (import\((?:"[^"\\]+"|'[^'\\]+')\))/gu, 'EXODUS_TEST_SYNC_IMPORT($1)')
      .replaceAll(
        /\bjest\.(mock|doMock|setMock|requireActual|requireMock)\(\s*("[^"\\]+"|'[^'\\]+')/gu,
        (_, method, raw) => {
          try {
            const arg = JSON.parse(raw[0] === "'" ? raw.replaceAll("'", '"') : raw) // fine because it doesn't have quotes or \
            const { alias } = config
            // Resolved as the bundle resolves it, so that the id names the file bundled
            const found =
              metroFiles.has(filepath) && !isAliased(arg)
                ? metro.resolve({
                    path: arg,
                    importer: filepath,
                    namespace: 'file',
                    kind: 'require-call',
                  })
                : null
            const file = Object.hasOwn(alias, arg)
              ? alias[arg]
              : found && !found.namespace
                ? metro.realPath(found.path)
                : filepathRequire.resolve(arg) // throws when not resolved
            assert(existsSync(file), `File ${file} does not exist`)
            const builtin = stringify(Object.hasOwn(alias, arg) ? arg.replace(/^node:/, '') : null)
            const id = `bundle:${relative(cwd, file)}`
            if (method.startsWith('require')) return `jest.${method}(${stringify(id)}`
            mocked.add(file)
            return `jest.__${method}Bundle(${stringify(id)},${builtin},()=>require(${raw})`
          } catch (err) {
            console.error(err)
            throw new Error(`Failed to mock ${raw}: not resolved`, { cause: err })
          }
        }
      )
  })

  if (files.length === 1) {
    config.define['process.argv'] = stringify(['exodus-test', resolve(files[0])])
  }

  if (options.platform !== 'bun') config.define['process.versions.bun'] = 'undefined'
  if (options.platform !== 'deno') config.define['process.versions.deno'] = 'undefined'
  if (options.platform !== 'electron') config.define['process.versions.electron'] = 'undefined'
  if (!hasNodeApis) {
    config.define['process.cwd'] = 'EXODUS_TEST_PROCESS.cwd'
    config.define['process.exit'] = 'EXODUS_TEST_PROCESS.exit'
  }

  if (metro) {
    config.define.__DEV__ = metro.define.__DEV__ // process.env.NODE_ENV stays the test run's, as in Jest
    // No syntax the Babel config lowers, but let and const, as test-bundler's own files keep them
    const lowered = Object.entries(await metro.supported()).filter(([k]) => k !== 'const-and-let')
    Object.assign(config.supported, Object.fromEntries(lowered))
    if (metro.tsconfigRaw) config.tsconfigRaw = metro.tsconfigRaw
  }

  let res = await buildWrap(config)
  assert.equal(res instanceof Error, res.errors.length > 0)

  let needRerun = false
  if (fsFilesContents.size > 0 || fsFilesDirs.size > 0) {
    // re-run as we detected that tests depend on fsReadFileSync contents
    config.define.EXODUS_TEST_FSFILES_CONTENTS = wrapFiles([...fsFilesContents.entries()])
    config.define.EXODUS_TEST_FSDIRS = stringify([...fsFilesDirs.entries()])
    needRerun = true
  }

  if (haveJestAPIs.expect || haveJestAPIs.exodus) {
    // re-run as we detected expect or jest.exodus usage and need to bundle those
    config.define.EXODUS_TEST_LOAD_EXPECT = stringify(haveJestAPIs.expect)
    config.define.EXODUS_TEST_LOAD_JESTEXODUS = stringify(haveJestAPIs.exodus)
    needRerun = true
  }

  if (needRerun) {
    res = await buildWrap(config)
    assert.equal(res instanceof Error, res.errors.length > 0)
  }

  if (res.errors.length === 0 && shouldInstallMocks) {
    const code = await readFile(outfile, 'utf8')
    const heads = {
      esm: /(var __esm = (?:function)?\((fn[\d]*), res[\d]*\)\s*(?:=>|\{\s*return)\s*)(function __init[\d]*\(\) \{)/u,
      cjs: /(var __commonJS = (?:function)?\((cb[\d]*), mod[\d]*\)\s*(?:=>|\{\s*return)\s*)(function __require[\d]*\(\) \{)/u,
    }
    const k = '__getOwnPropNames($2)[0]'
    const mock = (p, l, v) =>
      `var ${p}=new Set(),${l}=new Set(),${v}=new Map();$1${p}.add(${k}) && $3;{const k=${k};${l}.add(k);if (${v}.has(k))return ${v}.get(k)};`
    assert(heads.esm.test(code) && heads.cjs.test(code), 'Failed to match for module mocks')
    const patched = code
      .replace(heads.esm, mock('__mocksESMPossible', '__mocksESMLoaded', '__mocksESM')) // __mocksESM actually doesn't work
      .replace(heads.cjs, mock('__mocksCJSPossible', '__mocksCJSLoaded', '__mocksCJS'))
      .replaceAll('EXODUS_TEST_SYNC_IMPORT(Promise.resolve().then(', '((f=>f())(')
    assert(!patched.includes('EXODUS_TEST_SYNC_IMPORT'), "Failed to fix 'await import'")
    await writeFile(outfile, patched)
  }

  // if (res.errors.length === 0) require('fs').copyFileSync(outfile, 'tempout.cjs') // DEBUG

  // We treat warnings as errors, so just merge all them
  const errors = []
  if (res.warnings.length > 0) errors.push(...(await formatMessages(res.warnings, 'warning')))
  if (res.errors.length > 0) errors.push(...(await formatMessages(res.errors, 'error')))
  return { file: outfile, errors }
}
