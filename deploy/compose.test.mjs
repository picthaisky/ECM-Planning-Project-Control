// Checks of infra/staging/docker-compose.yml as Docker Compose reads it (needs the docker CLI with the
// compose plugin, but no running Docker). Run with: node --test deploy/*.test.mjs

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { REQUIRED_ON_CREATE, STACK_VARIABLES } from './portainer.mjs'

const file = (name) => fileURLToPath(new URL(name, import.meta.url))
const composeFile = file('../infra/staging/docker-compose.yml')
const source = readFileSync(composeFile, 'utf8')

const settings = {
  ...Object.fromEntries(REQUIRED_ON_CREATE.map((name) => [name, 'placeholder'])),
  IMAGE_REGISTRY: 'registry.example.com/cmplus',
  IMAGE_TAG: 'sha-0123456789ab',
  PROXY_PORT: '8850',
}

/** The environment of the test without any variable of the stack, then only what is given. */
function environment(given) {
  const env = { ...process.env }
  for (const name of STACK_VARIABLES) delete env[name]
  return { ...env, ...given }
}
const args = ['compose', '-p', 'compose-test', '-f', composeFile, 'config', '--format', 'json']
const resolve = (extra = {}) =>
  JSON.parse(execFileSync('docker', args, { env: environment({ ...settings, ...extra }), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))

test('Portainer Community Edition can run it: every image comes from the registry, and no file is mounted', () => {
  for (const [name, service] of Object.entries(resolve().services)) {
    assert.equal(service.build, undefined, `${name} is built on the host`)
    assert.match(service.image, /^registry\.example\.com\/cmplus\/cmplus-[a-z]+:sha-0123456789ab$/, name)
    for (const volume of service.volumes ?? []) assert.equal(volume.type, 'volume', `${name} mounts ${volume.source}`)
  }
})

test('only the proxy publishes a port, and the database never does', () => {
  const published = Object.entries(resolve().services).filter(([, service]) => service.ports?.length)
  assert.deepEqual(published.map(([name]) => name), ['proxy'])
  assert.deepEqual(published[0][1].ports.map((port) => [port.published, port.target]), [['8850', 8080]])
  assert.equal(resolve({ PROXY_BIND: '127.0.0.1' }).services.proxy.ports[0].host_ip, '127.0.0.1')
})

test('the api of a release starts only after its backup and its migrations succeeded', () => {
  const { services } = resolve()
  const waits = (name) => Object.fromEntries(Object.entries(services[name].depends_on).map(([on, { condition }]) => [on, condition]))
  assert.deepEqual(waits('db-prepare'), { mssql: 'service_healthy' })
  assert.deepEqual(waits('migrate'), { 'db-prepare': 'service_completed_successfully' })
  assert.deepEqual(waits('api'), { migrate: 'service_completed_successfully' })
  for (const name of ['db-prepare', 'migrate', 'seed']) assert.equal(services[name].restart, 'no', name)
  // db-prepare looks for the file where SQL Server wrote it.
  const backup = (name) => services[name].volumes.find((volume) => volume.source === 'mssql-backup')?.target
  assert.equal(backup('mssql'), '/backup')
  assert.equal(backup('db-prepare'), '/backup')
})

test('the database is healthy only when the app user can sign in to the app database', () => {
  const check = resolve().services.mssql.healthcheck.test.join(' ')
  assert.match(check, /-U "\$\$?MSSQL_APP_USER" -d "\$\$?MSSQL_APP_DB"/)
  assert.doesNotMatch(check, /-U sa\b/)
})

test('the api trusts X-Forwarded-For from the network of this stack only, and both move together (F-1)', () => {
  for (const [extra, subnet] of [[{}, '172.30.5.0/24'], [{ STACK_SUBNET: '10.77.0.0/24' }, '10.77.0.0/24']]) {
    const stack = resolve(extra)
    assert.deepEqual(stack.networks.internal.ipam.config.map((entry) => entry.subnet), [subnet])
    assert.equal(stack.services.api.environment.ForwardedHeaders__KnownNetwork, subnet)
  }
  const caddyfile = readFileSync(file('../infra/staging/Caddyfile'), 'utf8')
  assert.match(caddyfile, /^\t\ttrusted_proxies static \{\$OUTER_PROXY_CIDR\}\n\t\ttrusted_proxies_strict$/m)
  assert.equal(caddyfile.match(/header_up X-Forwarded-For \{client_ip\}/g).length, caddyfile.match(/reverse_proxy api:8080/g).length)
})

test('the api answers only for the staging host and its own health check (F-4)', () => {
  assert.equal(resolve({ STAGING_HOST: 'staging.example.com' }).services.api.environment.AllowedHosts, 'staging.example.com;127.0.0.1')
})

test('no secret has a default, and the stack does not start without one it needs', () => {
  for (const name of REQUIRED_ON_CREATE) {
    const { [name]: _, ...rest } = settings
    const done = spawnSync('docker', args, { env: environment(rest), encoding: 'utf8' })
    assert.notEqual(done.status, 0, `it starts without ${name}`)
    assert.match(done.stderr, new RegExp(name))
  }
  assert.equal(resolve().services.seed.environment.STAGING_SEED_PASSWORD, '')
})

test('portainer.mjs, the example file and the compose file know the same variables', () => {
  const used = new Set([...source.replaceAll(/^\s*#.*$/gm, '').matchAll(/\$\{([A-Z_]+)/g)].map((match) => match[1]))
  const example = new Set([...readFileSync(file('../infra/staging/.env.staging.example'), 'utf8').matchAll(/^([A-Z_]+)=/gm)].map((match) => match[1]))
  assert.deepEqual([...used].sort(), [...STACK_VARIABLES].sort())
  assert.deepEqual([...example].sort(), [...STACK_VARIABLES].sort())
})
