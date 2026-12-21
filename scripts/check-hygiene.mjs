#!/usr/bin/env node
/**
 * Open-source hygiene, package exports, optional-peer safety, and DSH bundle manifest verifier.
 */
import fs from 'node:fs'
import path from 'node:path'

const ROOT = process.cwd()

const FORBIDDEN_PATTERNS = [
  /\/Users\/[A-Za-z0-9._-]+/,
  /\/home\/[A-Za-z0-9._-]+/,
  /[A-Z]:\\Users\\[A-Za-z0-9._-]+/,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/,
  /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/,
]

const SKIP_DIRS = new Set(['node_modules', '.git', 'build-tests', 'coverage'])

let failures = 0
let scannedCount = 0

function fail(msg) {
  console.error(`HYGIENE FAIL: ${msg}`)
  failures += 1
}

function isBinaryBuffer(buf) {
  const limit = Math.min(buf.length, 4096)
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true
  }
  return false
}

function scanFile(fullPath) {
  const rel = path.relative(ROOT, fullPath).replace(/\\/g, '/')
  if (rel === 'scripts/check-hygiene.mjs') return
  const buf = fs.readFileSync(fullPath)
  if (isBinaryBuffer(buf)) return
  const text = buf.toString('utf8')
  scannedCount += 1
  for (const re of FORBIDDEN_PATTERNS) {
    if (re.test(text)) {
      fail(`${rel} matched forbidden pattern ${re}`)
    }
  }
}

function walkAll(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkAll(full)
      continue
    }
    scanFile(full)
  }
}

function listFilesRecursive(dir) {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full))
    } else {
      out.push(full)
    }
  }
  return out
}

// 1. Scan EVERY non-binary file in the workspace (including .map, .d.ts, LICENSE, NOTICE, locale, etc.)
walkAll(ROOT)

// 2. Validate package.json manifest, files, and ALL export targets
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

if (!pkg.dsh?.bundle?.patch) {
  fail('package.json missing dsh.bundle.patch')
} else {
  const patchPath = path.join(ROOT, pkg.dsh.bundle.patch)
  if (!fs.existsSync(patchPath)) {
    fail(`dsh.bundle.patch target missing: ${pkg.dsh.bundle.patch}`)
  } else {
    const patchText = fs.readFileSync(patchPath, 'utf8')
    if (patchText.includes('\t')) {
      fail('cordis.patch.yml must not contain tab indentation')
    }
    if (!/name:\s*dsh-plugin-penro-loop\b/.test(patchText)) {
      fail('cordis.patch.yml missing name: dsh-plugin-penro-loop')
    }
    if (!/-\s+id:\s*penro-loop\b/.test(patchText)) {
      fail('cordis.patch.yml missing penro-loop row id')
    }
    if (!/-\s+id:\s*compaction-basic\b/.test(patchText)) {
      fail('cordis.patch.yml missing compaction-basic override row')
    }
  }
}

function checkExportValue(exportKey, val) {
  if (typeof val === 'string') {
    if (val.includes('*')) {
      const dir = path.join(ROOT, path.dirname(val))
      const ext = path.extname(val)
      if (!fs.existsSync(dir)) {
        fail(`Export "${exportKey}" wildcard directory missing: ${val}`)
        return
      }
      const matched = fs.readdirSync(dir).filter(f => f.endsWith(ext))
      if (matched.length === 0) {
        fail(`Export "${exportKey}" wildcard matched zero files: ${val}`)
      }
      return
    }
    const targetPath = path.join(ROOT, val)
    if (!fs.existsSync(targetPath)) {
      fail(`Export "${exportKey}" target missing: ${val}`)
    }
    return
  }
  if (val && typeof val === 'object') {
    for (const subVal of Object.values(val)) {
      checkExportValue(exportKey, subVal)
    }
  }
}

for (const [expKey, expVal] of Object.entries(pkg.exports ?? {})) {
  checkExportValue(expKey, expVal)
}

// Verify every exact entry in package.json `files` exists (and glob roots have matches)
for (const pattern of pkg.files ?? []) {
  if (!pattern.includes('*')) {
    if (!fs.existsSync(path.join(ROOT, pattern))) {
      fail(`package.json files entry missing: ${pattern}`)
    }
  } else {
    const rootDir = pattern.split('*')[0].replace(/\/+$/, '')
    const matches = listFilesRecursive(path.join(ROOT, rootDir))
    if (matches.length === 0) {
      fail(`package.json files glob "${pattern}" matched zero files`)
    }
  }
}

// 3. Verify optional peerDependencies have ZERO runtime ESM imports in emitted lib/**/*.js
const optionalPeers = Object.entries(pkg.peerDependenciesMeta ?? {})
  .filter(([, meta]) => meta && meta.optional === true)
  .map(([name]) => name)

const emittedJsFiles = listFilesRecursive(path.join(ROOT, 'lib')).filter(f => f.endsWith('.js'))
if (emittedJsFiles.length === 0) {
  fail('No emitted lib/**/*.js files found — run npm run build first')
}
for (const jsFile of emittedJsFiles) {
  const code = fs.readFileSync(jsFile, 'utf8')
  const rel = path.relative(ROOT, jsFile).replace(/\\/g, '/')
  for (const peer of optionalPeers) {
    const escaped = peer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const staticImportRe = new RegExp(`(?:import\\s+(?:[^'"]*from\\s+)?|import\\s*\\(\\s*)['"]${escaped}(?:\\/[^'"]*)?['"]`)
    if (staticImportRe.test(code)) {
      fail(`${rel} has a runtime import of optional peerDependency "${peer}"`)
    }
  }
}

// 4. Validate locale consistency (en.json vs zh.json)
const enLoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale/en.json'), 'utf8'))
const zhLoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale/zh.json'), 'utf8'))

for (const [name, parsed] of [
  ['locale/en.json', enLoc],
  ['locale/zh.json', zhLoc],
]) {
  if (!parsed?.meta?.title || !parsed?.meta?.description) {
    fail(`${name} missing meta.title or meta.description`)
  }
}

function compareKeys(a, b, prefix) {
  const aKeys = Object.keys(a ?? {}).sort()
  const bKeys = Object.keys(b ?? {}).sort()
  if (JSON.stringify(aKeys) !== JSON.stringify(bKeys)) {
    fail(`Locale key mismatch at ${prefix}: en=[${aKeys.join(',')}] vs zh=[${bKeys.join(',')}]`)
  }
}
compareKeys(enLoc, zhLoc, 'root')
compareKeys(enLoc.meta, zhLoc.meta, 'meta')

if (failures > 0) {
  process.exit(1)
}
console.log(
  `Hygiene, exports, optional-peer, locale & DSH bundle manifest checks passed (${scannedCount} files scanned, ${emittedJsFiles.length} emitted JS modules verified).`,
)
