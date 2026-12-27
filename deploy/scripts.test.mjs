// Tests of smoke-test.mjs, new-migrations.mjs, check-nuget.mjs and pre-migrate.sh, each against a fake of
// what it talks to. Run with: node --test deploy/*.test.mjs
// The same scripts against the real stack: deploy/check-stack.sh.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { blocking } from './check-nuget.mjs'
import { describe as describeMigrations, migrationsAt } from './new-migrations.mjs'
import { smokeTest } from './smoke-test.mjs'

describe('smoke test', () => {
  const account = { email: 'qa@example.com', password: 'placeholder-qa' }
  const page = '<title>CM+ Project Control</title>'
  const nosniff = { 'x-content-type-options': 'nosniff' }

  /** A stack that works, with `broken` answers in place of its own. */
  function stack(broken = {}) {
    const asked = []
    const fetchImpl = async (url, { method = 'GET', headers = {}, body } = {}) => {
      const key = `${method} ${url.pathname}`
      asked.push({ key, headers, body: body && JSON.parse(body) })
      if (broken[key]) return broken[key]()
      if (key === 'GET /') return new Response(page)
      if (key === 'POST /api/v1/auth/login') {
        return JSON.parse(body).email === account.email ? Response.json({ accessToken: 'token-1' }) : new Response('', { status: 401 })
      }
      if (key === 'GET /api/v1/projects') return new Response('[]', { status: headers.Authorization === 'Bearer token-1' ? 200 : 401, headers: nosniff })
      return new Response('', { status: 404 })
    }
    return { asked, fetchImpl }
  }
  const run = async (broken, env = {}) => {
    const { asked, fetchImpl } = stack(broken)
    const lines = []
    const error = await smokeTest({ SMOKE_BASE_URL: 'https://staging.example.com', ...env }, { fetchImpl, log: (line) => lines.push(line) }).then(() => null, (e) => e)
    return { asked, error, output: lines.join('\n') }
  }
  const signedIn = { SMOKE_EMAIL: account.email, SMOKE_PASSWORD: 'placeholder-qa' }

  it('passes on a stack that serves, with and without an account, and never prints the password', async () => {
    const without = await run()
    assert.equal(without.error, null, without.output)
    assert.match(without.output, /^skip {2}signing in/m)
    const withAccount = await run({}, signedIn)
    assert.equal(withAccount.error, null, withAccount.output)
    assert.equal(withAccount.asked.at(-1).headers.Authorization, 'Bearer token-1')
    assert.doesNotMatch(withAccount.output, /placeholder-qa|token-1/)
  })

  it('fails on each thing that is wrong, and shows all of them in one run', async () => {
    for (const [key, answer] of [
      ['GET /', () => new Response('<title>Welcome to nginx!</title>')],
      ['GET /', () => new Response('', { status: 502 })],
      ['GET /api/v1/projects', () => new Response('[]', { status: 200, headers: nosniff })],
      ['GET /api/v1/projects', () => new Response('', { status: 401 })],
      // The SPA answering for the api.
      ['POST /api/v1/auth/login', () => new Response(page)],
      ['GET /', () => { throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') }) }],
    ]) {
      const { error, output } = await run({ [key]: answer })
      assert.match(error?.message ?? 'passed', /^1 of the checks failed/, key)
      assert.match(output, /^FAIL/m)
    }
    const all = await run({ 'GET /': () => new Response(''), 'GET /api/v1/projects': () => new Response('') })
    assert.match(all.error.message, /^2 of the checks failed/)
  })

  it('refuses half an account, and no address', async () => {
    assert.match((await run({}, { SMOKE_EMAIL: account.email })).error.message, /both SMOKE_EMAIL and SMOKE_PASSWORD/)
    assert.match((await run({}, { SMOKE_BASE_URL: '' })).error.message, /SMOKE_BASE_URL is not set/)
  })
})

describe('new migrations', () => {
  const folder = 'backend/src/CMPlus.Infrastructure/Migrations'
  const commits = {
    aaaaaaaaaaaa: ['20260101000000_One'],
    HEAD: ['20260101000000_One', '20260202000000_Two_EvmPeriodSnapshot'],
    dddddddddddd: ['20260101000000_One', '20260111000000_Reverted'],
    bbbbbbbbbbbb: ['20260101000000_One', '20260202000000_Two_EvmPeriodSnapshot', '20260303000000_Three'],
  }
  const run = (_ls, _r, _names, revision) => {
    if (!commits[revision]) throw new Error('not a tree object')
    return [...commits[revision].flatMap((name) => [`${folder}/${name}.Designer.cs`, `${folder}/${name}.cs`]), `${folder}/CmPlusDbContextModelSnapshot.cs`].join('\n')
  }
  const from = (version) => describeMigrations({ HEALTH_URL: 'https://x/health/ready' }, { run, fetchImpl: async () => Response.json({ version }) })

  it('counts each migration once, and not the model snapshot', () => {
    assert.deepEqual(migrationsAt('HEAD', run), commits.HEAD)
  })

  it('names what the release adds to the running one', async () => {
    assert.equal(await from('sha-aaaaaaaaaaaa'), '1: 20260202000000_Two_EvmPeriodSnapshot')
  })

  it('says so when the release is older than the database', async () => {
    assert.equal(await from('sha-bbbbbbbbbbbb'), 'none. The database already has 1 this release does not know: 20260303000000_Three')
    // One was reverted and another added: both have to be said.
    assert.equal(await from('sha-dddddddddddd'), '1: 20260202000000_Two_EvmPeriodSnapshot. The database already has 1 this release does not know: 20260111000000_Reverted')
  })

  it('answers "unknown" and never "none" when it cannot tell', async () => {
    for (const version of ['sha-cccccccccccc', 'dev', undefined, 'sha-aaaaaaaaaaaa; rm -rf /']) assert.match(await from(version), /^unknown, /, version)
    assert.match(await describeMigrations({}, { run }), /^unknown, /)
    assert.match(await describeMigrations({ HEALTH_URL: 'https://x' }, { run, fetchImpl: async () => new Response('<html>') }), /^unknown, /)
  })
})

describe('NuGet advisories', () => {
  const report = (severity, group = 'transitivePackages') => ({
    projects: [{ path: 'a.csproj' }, { path: 'b.csproj', frameworks: [{ [group]: [{ id: 'Pkg', resolvedVersion: '1.0', vulnerabilities: [{ severity, advisoryurl: 'GHSA-1' }] }] }] }],
  })

  it('blocks High and Critical, direct or not, and nothing below', () => {
    for (const severity of ['High', 'Critical']) for (const group of ['topLevelPackages', 'transitivePackages']) assert.deepEqual(blocking(report(severity, group)), [`${severity}: Pkg 1.0 GHSA-1`])
    for (const severity of ['Low', 'Moderate']) assert.deepEqual(blocking(report(severity)), [])
  })

  it('does not take a report about nothing for a clean one', () => {
    for (const empty of [{}, null, { projects: [] }]) assert.throws(() => blocking(empty), /names no project/)
  })
})

describe('pre-migrate.sh', () => {
  const script = fileURLToPath(new URL('../infra/docker/mssql/ops/pre-migrate.sh', import.meta.url)).replaceAll('\\', '/')
  const skip = spawnSync('bash', ['-c', 'exit 0']).status !== 0
  const temporary = []
  let dir

  after(() => temporary.forEach((path) => rmSync(path, { recursive: true, force: true })))
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cmplus-pre-migrate-'))
    temporary.push(dir)
    // Answers the count of tables and the preflight queries as told, and writes the file of a backup.
    writeFileSync(join(dir, 'sqlcmd'), [
      '#!/bin/bash',
      'printf "%s\\n" "$*" >> "$FAKE_LOG"',
      'case "$*" in',
      '  *sys.tables*) printf "%s\\n" "${FAKE_TABLES-5}"; exit "${FAKE_TABLES_STATUS:-0}" ;;',
      '  *preflight*) printf "%s" "${FAKE_ROWS:-}" ;;',
      '  *"BACKUP DATABASE"*) [ -z "${FAKE_BACKUP_STATUS:-}" ] || exit "$FAKE_BACKUP_STATUS"',
      '    f="$*"; f="${f#*DISK = N\\\'}"; echo data > "${f%%\\\'*}" ;;',
      'esac',
      '',
    ].join('\n'), { mode: 0o755 })
  })

  function run(env = {}) {
    const done = spawnSync('bash', [script], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, SQLCMD: join(dir, 'sqlcmd'), FAKE_LOG: join(dir, 'log'), BACKUP_DIR: dir, DEPLOY_TAG: 'sha-new', MSSQL_APP_PASSWORD: 'placeholder', ...env },
    })
    let log = ''
    try { log = readFileSync(join(dir, 'log'), 'utf8') } catch { /* sqlcmd was never called */ }
    return { status: done.status, output: done.stdout + done.stderr, log, backups: readdirSync(dir).filter((name) => name.endsWith('.bak')).sort() }
  }

  it('checks, backs up under the name of the release, and keeps the password off the command line', { skip }, () => {
    const { status, output, log, backups } = run()
    assert.equal(status, 0, output)
    assert.match(log, /preflight[\s\S]*BACKUP DATABASE \[CMPlusDb\][^\n]*COPY_ONLY, INIT, CHECKSUM/)
    assert.equal(backups.length, 1)
    assert.match(backups[0], /^CMPlusDb_predeploy_\d{8}T\d{6}Z_sha-new\.bak$/)
    assert.doesNotMatch(log + output, /placeholder/)
  })

  it('skips only a database that provably has no table', { skip }, () => {
    const empty = run({ FAKE_TABLES: '0' })
    assert.equal(empty.status, 0)
    assert.deepEqual(empty.backups, [])
    for (const env of [{ FAKE_TABLES: '' }, { FAKE_TABLES: 'Login failed' }, { FAKE_TABLES: '0', FAKE_TABLES_STATUS: '1' }]) {
      const { status, backups } = run(env)
      assert.notEqual(status, 0, JSON.stringify(env))
      assert.deepEqual(backups, [])
    }
  })

  it('stops before the backup when a preflight check finds rows', { skip }, () => {
    const { status, output, log } = run({ FAKE_ROWS: 'tenant-1 VO 2' })
    assert.equal(status, 1)
    assert.match(output, /tenant-1 VO 2[\s\S]*approval-policy-single-active\.sql found the rows above/)
    assert.doesNotMatch(log, /BACKUP DATABASE/)
  })

  it('fails when the backup fails', { skip }, () => {
    assert.notEqual(run({ FAKE_BACKUP_STATUS: '1' }).status, 0)
  })

  it('removes the oldest of its own backups and nothing else', { skip }, () => {
    for (const day of ['01', '02', '03']) writeFileSync(join(dir, `CMPlusDb_predeploy_202601${day}T000000Z_sha-old.bak`), 'x')
    writeFileSync(join(dir, 'CMPlusDb_FULL_20250101.bak'), 'x')
    const { status, backups } = run({ BACKUP_KEEP: '2' })
    assert.equal(status, 0)
    assert.equal(backups.length, 3)
    assert.deepEqual(backups.slice(0, 2), ['CMPlusDb_FULL_20250101.bak', 'CMPlusDb_predeploy_20260103T000000Z_sha-old.bak'])
    assert.match(backups[2], /_sha-new\.bak$/)
  })

  it('takes no name that could be part of another statement or path', { skip }, () => {
    for (const env of [{ DEPLOY_TAG: "x'; DROP" }, { DEPLOY_TAG: '../x' }, { MSSQL_APP_DB: 'a]; --' }, { BACKUP_KEEP: '0' }, { DEPLOY_TAG: '' }]) {
      const { status, log } = run(env)
      assert.notEqual(status, 0, JSON.stringify(env))
      assert.equal(log, '')
    }
  })
})
