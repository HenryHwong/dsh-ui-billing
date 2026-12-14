#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const manifestPath = join(repoRoot, 'package.json')
const indexPath = join(repoRoot, 'index.json')
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const COMMIT = /^[0-9a-f]{40}$/

function usage() {
  return [
    'Usage: node scripts/update-market-index.mjs [options]',
    '',
    'Adds the current package version to index.json with a pinned Git source.',
    '',
    'Options:',
    '  --commit <ref>       Git commit to pin (default: HEAD)',
    '  --open-issue <n>     Comment the new version on the Open Plugin Market issue',
    '  -h, --help           Show this help',
  ].join('\n')
}

function parseArgs(argv) {
  const options = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--commit') {
      options.commit = argv[++i]
      if (options.commit === undefined) throw new Error('--commit needs a Git ref')
    } else if (arg === '--open-issue') {
      options.openIssue = argv[++i]
      if (options.openIssue === undefined) throw new Error('--open-issue needs an issue number')
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return options
}

function git(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()
}

function repositoryWebUrl(value) {
  if (typeof value !== 'string') throw new Error('package.json repository.url is missing')
  const url = value.replace(/^git\+/, '').replace(/\.git$/, '')
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:' || parsed.href !== url) {
    throw new Error(`repository.url must resolve to a canonical HTTPS URL: ${value}`)
  }
  return url
}

function readManifest() {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (typeof manifest.name !== 'string' || manifest.name === '') throw new Error('package.json name is missing')
  if (typeof manifest.version !== 'string' || !SEMVER.test(manifest.version)) {
    throw new Error(`package.json version must be exact SemVer: ${manifest.version}`)
  }
  if (typeof manifest.description !== 'string' || manifest.description === '') {
    throw new Error('package.json description is missing')
  }
  const engine = manifest.engines?.dsh
  if (typeof engine !== 'string' || engine.trim() === '') {
    throw new Error('package.json engines.dsh is missing')
  }
  const keywords = Array.isArray(manifest.keywords) && manifest.keywords.every((word) => typeof word === 'string')
    ? manifest.keywords
    : undefined
  return {
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    homepage: typeof manifest.homepage === 'string' ? manifest.homepage : undefined,
    repositoryUrl: repositoryWebUrl(manifest.repository?.url),
    engine: engine.trim(),
    keywords,
  }
}

function readIndex(packageName, manifest) {
  if (existsSync(indexPath)) {
    const existing = JSON.parse(readFileSync(indexPath, 'utf8'))
    if (existing.format !== 1 || !Array.isArray(existing.plugins)) {
      throw new Error('index.json is not a format 1 market index')
    }
    return existing
  }
  return {
    format: 1,
    title: 'HenryHwong DSH plugins',
    plugins: [{
      name: packageName,
      title: 'Billing',
      description: manifest.description,
      ...manifest.homepage === undefined ? {} : { homepage: manifest.homepage },
      repository: { url: manifest.repositoryUrl },
      ...manifest.keywords === undefined ? {} : { metadata: { keywords: manifest.keywords } },
      versions: [],
    }],
  }
}

function pluginEntry(index, manifest) {
  let plugin = index.plugins.find((entry) => entry.name === manifest.name)
  if (plugin === undefined) {
    plugin = {
      name: manifest.name,
      title: 'Billing',
      description: manifest.description,
      repository: { url: manifest.repositoryUrl },
      versions: [],
    }
    index.plugins.push(plugin)
  }
  plugin.description ??= manifest.description
  if (manifest.homepage !== undefined) plugin.homepage ??= manifest.homepage
  plugin.repository ??= { url: manifest.repositoryUrl }
  if (manifest.keywords !== undefined) {
    plugin.metadata = { ...plugin.metadata, keywords: manifest.keywords }
  }
  plugin.versions ??= []
  return plugin
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(usage())
    return
  }
  const manifest = readManifest()
  const commit = git(['rev-parse', '--verify', `${options.commit ?? 'HEAD'}^{commit}`])
  if (!COMMIT.test(commit)) throw new Error(`unexpected commit id: ${commit}`)
  const publishTimestamp = Number(git(['show', '-s', '--format=%ct', commit]))
  const index = readIndex(manifest.name, manifest)
  const plugin = pluginEntry(index, manifest)
  const existing = plugin.versions.find((version) => version.version === manifest.version)
  if (existing !== undefined) {
    console.log(`index.json already lists ${manifest.name}@${manifest.version} (${existing.source?.commit ?? existing.source?.type})`)
  } else {
    plugin.versions.push({
      version: manifest.version,
      publishTimestamp,
      source: { type: 'git', url: manifest.repositoryUrl, commit },
      engines: { dsh: manifest.engine },
    })
    writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`)
    console.log(`indexed ${manifest.name}@${manifest.version} at ${commit}`)
  }
  if (options.openIssue !== undefined) {
    const issue = Number(options.openIssue)
    if (!Number.isInteger(issue) || issue <= 0) throw new Error(`invalid issue number: ${options.openIssue}`)
    const listedCommit = existing?.source?.type === 'git' ? existing.source.commit : commit
    const path = new URL(manifest.repositoryUrl).pathname.split('/').filter(Boolean)
    const indexUrl = `https://raw.githubusercontent.com/${path[0]}/${path[1]}/main/index.json`
    const body = `${manifest.name}@${manifest.version} is available from Git commit ${listedCommit}. Index: ${indexUrl}`
    execFileSync('gh', ['issue', 'comment', String(issue), '--repo', 'polang233/dsh-plugin-index', '--body', body], {
      cwd: repoRoot,
      stdio: 'inherit',
    })
  }
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
