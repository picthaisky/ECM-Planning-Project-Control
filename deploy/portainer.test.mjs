// Tests for portainer.mjs against a fake Portainer. Run with: node --test deploy/*.test.mjs
// Adapted from senic-pos-saas-system.
// The request shapes asserted here follow Portainer's source (api/http/handler/stacks); they
// document what this script sends, not a guarantee of how a given Portainer version behaves.

import assert from 'node:assert/strict'
import http from 'node:http'
import { after, before, beforeEach, describe, it } from 'node:test'
import { createStack, deploy, DeployError, mergeEnv, REQUIRED_ON_CREATE, stackEnvFrom, waitHealthy } from './portainer.mjs'

/** Requests received by the fake server, and the stacks it "has". */
let requests
let stacks
let answer
let server
let baseUrl

const quiet = { log: () => {} }

before(async () => {
  server = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const url = new URL(req.url, 'http://fake')
    requests.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      apiKey: req.headers['x-api-key'],
      body: body ? JSON.parse(body) : undefined,
    })
    const reply = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(data === undefined ? '' : JSON.stringify(data))
    }

    const forced = answer?.(req.method, url.pathname)
    if (forced?.after) await new Promise((resolve) => setTimeout(resolve, forced.after))
    if (forced) return reply(forced.status, forced.body)
    if (req.method === 'GET' && url.pathname === '/api/stacks') return reply(200, stacks)
    const one = url.pathname.match(/^\/api\/stacks\/(\d+)$/)
    if (req.method === 'GET' && one) return reply(200, stacks.find((s) => s.Id === Number(one[1])))
    if (req.method === 'POST' && url.pathname === '/api/stacks/create/standalone/repository') return reply(200, { Id: 7 })
    if (req.method === 'PUT' && /^\/api\/stacks\/\d+\/git\/redeploy$/.test(url.pathname)) return reply(200, {})
    if (url.pathname === '/health/ready') return reply(200, { status: 'healthy', version: 'sha-new' })
    reply(404, { message: 'not found' })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(() => server.close())

beforeEach(() => {
  requests = []
  answer = null
  stacks = [
    {
      Id: 3,
      Name: 'cmplus-staging',
      EndpointId: 2,
      Env: [
        { name: 'MSSQL_APP_PASSWORD', value: 'db-placeholder' },
        { name: 'JWT_SIGNING_KEY', value: 'jwt-placeholder' },
        { name: 'IMAGE_TAG', value: 'sha-old' },
      ],
      GitConfig: { ReferenceName: 'refs/heads/main', Authentication: null },
    },
  ]
})

const apiEnv = (extra = {}) => ({ PORTAINER_URL: `${baseUrl}/`, PORTAINER_API_KEY: 'key-123', ...extra })

describe('stack variables', () => {
  it('takes only the known, non-empty variables from the environment', () => {
    const env = { IMAGE_TAG: 'sha-1', JWT_SIGNING_KEY: '  ', PATH: '/usr/bin', MSSQL_APP_PASSWORD: 'p' }

    assert.deepEqual(stackEnvFrom(env), [
      { name: 'IMAGE_TAG', value: 'sha-1' },
      { name: 'MSSQL_APP_PASSWORD', value: 'p' },
    ])
  })

  it('merges overrides over the current values and keeps everything else', () => {
    const merged = mergeEnv(
      [
        { name: 'JWT_SIGNING_KEY', value: 'keep' },
        { name: 'IMAGE_TAG', value: 'old' },
      ],
      [
        { name: 'IMAGE_TAG', value: 'new' },
        { name: 'PROXY_PORT', value: '80' },
      ],
    )

    assert.deepEqual(merged, [
      { name: 'JWT_SIGNING_KEY', value: 'keep' },
      { name: 'IMAGE_TAG', value: 'new' },
      { name: 'PROXY_PORT', value: '80' },
    ])
  })
})

describe('create', () => {
  /** Every variable the stack cannot start without. */
  const complete = Object.fromEntries(REQUIRED_ON_CREATE.map((name) => [name, `value of ${name}`]))
  const createEnv = (extra = {}) =>
    apiEnv({
      PORTAINER_ENDPOINT_ID: '2',
      PORTAINER_STACK_NAME: 'cmplus-new',
      REPO_URL: 'https://github.com/example/repo',
      ...complete,
      ...extra,
    })

  it('creates a Git-based stack with the compose path and variables', async () => {
    await createStack(createEnv(), quiet)

    const create = requests.find((r) => r.method === 'POST')
    assert.equal(create.path, '/api/stacks/create/standalone/repository')
    assert.deepEqual(create.query, { endpointId: '2' })
    assert.equal(create.apiKey, 'key-123')
    assert.deepEqual(create.body, {
      name: 'cmplus-new',
      repositoryURL: 'https://github.com/example/repo',
      repositoryReferenceName: 'refs/heads/main',
      composeFile: 'infra/staging/docker-compose.yml',
      repositoryAuthentication: false,
      env: REQUIRED_ON_CREATE.map((name) => ({ name, value: `value of ${name}` })),
    })
  })

  it('refuses to touch a stack that already exists', async () => {
    await assert.rejects(createStack(createEnv({ PORTAINER_STACK_NAME: 'cmplus-staging' }), quiet), /already exists/)
    assert.equal(requests.filter((r) => r.method !== 'GET').length, 0)
  })

  it('refuses to create a stack that could not start', async () => {
    for (const name of REQUIRED_ON_CREATE) {
      await assert.rejects(createStack(createEnv({ [name]: ' ' }), quiet), new RegExp(`^Error: ${name} is not set`))
    }
    assert.equal(requests.length, 0)
  })
})

describe('deploy through the API', () => {
  it('pins the new image tag and keeps the secrets already stored in the stack', async () => {
    await deploy(apiEnv({ IMAGE_TAG: 'sha-new' }), quiet)

    const redeploy = requests.find((r) => r.method === 'PUT')
    assert.equal(redeploy.path, '/api/stacks/3/git/redeploy')
    assert.deepEqual(redeploy.query, { endpointId: '2' })
    assert.deepEqual(redeploy.body, {
      env: [
        { name: 'MSSQL_APP_PASSWORD', value: 'db-placeholder' },
        { name: 'JWT_SIGNING_KEY', value: 'jwt-placeholder' },
        { name: 'IMAGE_TAG', value: 'sha-new' },
      ],
      prune: true,
      repullImageAndRedeploy: true,
      pullImage: true,
      repositoryReferenceName: 'refs/heads/main',
      repositoryAuthentication: false,
    })
  })

  it('sets the registry with the tag when both are given, and says what ran before', async () => {
    const lines = []
    await deploy(apiEnv({ IMAGE_TAG: 'sha-new', IMAGE_REGISTRY: 'registry.example.com/cmplus' }), { log: (line) => lines.push(line) })

    assert.deepEqual(requests.find((r) => r.method === 'PUT').body.env, [
      { name: 'MSSQL_APP_PASSWORD', value: 'db-placeholder' },
      { name: 'JWT_SIGNING_KEY', value: 'jwt-placeholder' },
      { name: 'IMAGE_TAG', value: 'sha-new' },
      { name: 'IMAGE_REGISTRY', value: 'registry.example.com/cmplus' },
    ])
    assert.match(lines.join('\n'), /Variables updated: IMAGE_REGISTRY, IMAGE_TAG\. Before: IMAGE_TAG sha-old, IMAGE_REGISTRY not set\./)
    assert.doesNotMatch(lines.join('\n'), /db-placeholder|jwt-placeholder|key-123/)
  })

  it('keeps repository authentication on for a stack that uses it', async () => {
    stacks[0].GitConfig.Authentication = { Username: 'bot' }

    await deploy(apiEnv(), quiet)

    assert.equal(requests.find((r) => r.method === 'PUT').body.repositoryAuthentication, true)
  })

  it('can address the stack by id', async () => {
    await deploy(apiEnv({ PORTAINER_STACK_ID: '3' }), quiet)

    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.path}`),
      ['GET /api/stacks/3', 'PUT /api/stacks/3/git/redeploy'],
    )
  })

  it('refuses a stack answered without its variables, and sends nothing', async () => {
    for (const env of [[], undefined]) {
      stacks[0].Env = env
      await assert.rejects(deploy(apiEnv({ IMAGE_TAG: 'sha-new' }), quiet), /without the variables of stack "cmplus-staging".*nothing was deployed/)
    }
    assert.equal(requests.filter((r) => r.method === 'PUT').length, 0)
  })

  it('refuses a stack id that is not a number, and does not repeat the stack\'s values from an error', async () => {
    await assert.rejects(deploy(apiEnv({ PORTAINER_STACK_ID: '3/../users' }), quiet), /PORTAINER_STACK_ID must be a number/)
    answer = (method) => (method === 'PUT' ? { status: 500, body: { message: 'could not start with db-placeholder and jwt-placeholder' } } : null)
    await assert.rejects(deploy(apiEnv({ IMAGE_TAG: 'sha-new' }), quiet), (error) => {
      assert.match(error.message, /could not start with \(hidden\) and \(hidden\)/)
      assert.doesNotMatch(error.message, /db-placeholder|jwt-placeholder/)
      return true
    })
  })

  it('leaves a redeploy that was sent and not answered to wait-healthy, and is an error when nothing could tell', async () => {
    answer = (method) => (method === 'PUT' ? { status: 200, body: {}, after: 400 } : null)
    const lines = []
    await deploy(apiEnv({ IMAGE_TAG: 'sha-new', DEPLOY_TIMEOUT_SECONDS: '0.1', HEALTH_URL: `${baseUrl}/health/ready` }), { log: (line) => lines.push(line) })
    assert.match(lines.join('\n'), /^Warning: .*no answer in time.*was sent, so it may be running or done\. The outcome is unknown: wait-healthy decides/)

    await assert.rejects(deploy(apiEnv({ IMAGE_TAG: 'sha-new', DEPLOY_TIMEOUT_SECONDS: '0.1' }), quiet), /The outcome is unknown: look at the stack in Portainer/)

    // A gateway that answers for Portainer does not know either. Portainer's own error is a refusal.
    for (const status of [502, 504, 524]) {
      answer = (method) => (method === 'PUT' ? { status, body: 'gateway' } : null)
      await assert.rejects(deploy(apiEnv({ IMAGE_TAG: 'sha-new' }), quiet), new RegExp(`A gateway in front of Portainer answered PUT .* with ${status}\\..*outcome is unknown`))
    }
    answer = (method) => (method === 'PUT' ? { status: 500, body: { message: 'compose failed' } } : null)
    await assert.rejects(deploy(apiEnv({ IMAGE_TAG: 'sha-new' }), quiet), /failed with 500: compose failed/)
  })

  it('fails clearly when the stack does not exist', async () => {
    await assert.rejects(deploy(apiEnv({ PORTAINER_STACK_NAME: 'missing' }), quiet), /does not exist\. Run "create" first/)
  })

  it('explains a 409 and never prints the API key', async () => {
    answer = (method) => (method === 'PUT' ? { status: 409, body: { message: 'Stack deployment is already in progress' } } : null)

    await assert.rejects(deploy(apiEnv(), quiet), (error) => {
      assert.ok(error instanceof DeployError)
      assert.match(error.message, /409: Stack deployment is already in progress/)
      assert.doesNotMatch(error.message, /key-123/)
      return true
    })
  })

  it('reports an unreachable Portainer without a stack trace', async () => {
    await assert.rejects(
      deploy({ PORTAINER_URL: 'http://127.0.0.1:1', PORTAINER_API_KEY: 'key-123' }, quiet),
      /Cannot reach Portainer at http:\/\/127\.0\.0\.1:1/,
    )
  })
})

describe('wait-healthy', () => {
  const fast = { ...quiet, sleep: async () => {} }

  it('never accepts whatever version happens to be running', async () => {
    for (const EXPECTED_VERSION of [undefined, '', ' ']) {
      await assert.rejects(waitHealthy({ HEALTH_URL: `${baseUrl}/health/ready`, EXPECTED_VERSION }, fast), /EXPECTED_VERSION is not set/)
    }
  })

  it('does not take an answer without a version for the new one', async () => {
    for (const body of ['{}', 'null', '<html></html>']) {
      const fetchImpl = async () => new Response(body)
      await assert.rejects(
        waitHealthy({ HEALTH_URL: 'http://fake/health/ready', EXPECTED_VERSION: 'sha-new', HEALTH_TIMEOUT_SECONDS: '0' }, { ...fast, fetchImpl }),
        /did not become healthy on version sha-new/,
      )
    }
  })

  it('returns once the expected version is live', async () => {
    await waitHealthy({ HEALTH_URL: `${baseUrl}/health/ready`, EXPECTED_VERSION: 'sha-new' }, fast)
  })

  it('times out while the old version is still running', async () => {
    await assert.rejects(
      waitHealthy({ HEALTH_URL: `${baseUrl}/health/ready`, EXPECTED_VERSION: 'sha-newer', HEALTH_TIMEOUT_SECONDS: '0' }, fast),
      /did not become healthy on version sha-newer within 0s \(still running version sha-new\)/,
    )
  })
})
