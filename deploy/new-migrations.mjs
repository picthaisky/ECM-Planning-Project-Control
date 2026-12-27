#!/usr/bin/env node
// Prints, in one line, which EF Core migrations the checked-out commit has that the running stack does
// not: what the person who approves a deployment has to know. Needs Node 20+ and git.
//
//   HEALTH_URL=https://<staging-host>/health/ready node deploy/new-migrations.mjs
//
// Never fails: a stack that is down or not there yet is answered with "unknown", not with an error.

import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const FOLDER = 'backend/src/CMPlus.Infrastructure/Migrations'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })

/** The names of the migrations in a commit, oldest first. */
export function migrationsAt(revision, run = git) {
  return run('ls-tree', '-r', '--name-only', revision, '--', FOLDER)
    .split('\n')
    .map((path) => path.match(/\/(\d{14}_\w+)\.cs$/)?.[1])
    .filter(Boolean)
    .sort()
}

/** The commit the running stack reports, or null. */
export async function runningCommit(healthUrl, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(healthUrl, { signal: AbortSignal.timeout(15_000) })
    const { version } = await response.json()
    return /^sha-([0-9a-f]{12})$/.exec(version)?.[1] ?? null
  } catch {
    return null
  }
}

export async function describe(env, { fetchImpl = fetch, run = git } = {}) {
  const here = migrationsAt('HEAD', run)
  const commit = env.HEALTH_URL?.trim() ? await runningCommit(env.HEALTH_URL.trim(), fetchImpl) : null
  if (!commit) return `unknown, because the running version is not known (this release has ${here.length})`
  let there
  try {
    there = new Set(migrationsAt(commit, run))
  } catch {
    return `unknown, because the running version sha-${commit} is not in this repository's history (this release has ${here.length})`
  }
  const added = here.filter((name) => !there.has(name))
  const gone = [...there].filter((name) => !here.includes(name))
  const toRun = added.length > 0 ? `${added.length}: ${added.join(', ')}` : 'none'
  // The database is never taken back: this release then runs on a schema it does not know.
  return gone.length > 0 ? `${toRun}. The database already has ${gone.length} this release does not know: ${gone.join(', ')}` : toRun
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(await describe(process.env))
}
