#!/usr/bin/env node
// Asks a running CM+ stack the few questions whose answers show that it serves, through its public
// address. Changes nothing. No dependencies; needs Node 20+.
//
//   SMOKE_BASE_URL=https://<staging-host> [SMOKE_EMAIL=… SMOKE_PASSWORD=…] node deploy/smoke-test.mjs
//
// With an account it also signs in and reads that account's projects. The browser test of the critical
// screens is web/e2e/smoke.spec.ts (`npm run test:e2e:smoke`).

import { pathToFileURL } from 'node:url'

export class SmokeError extends Error {}

/** An account no tenant has: `.invalid` is reserved, and a failed sign-in must not count against a real one. */
const NOBODY = { email: 'smoke-test@nobody.invalid', password: 'placeholder-of-nobody' }

export async function smokeTest(env, { fetchImpl = fetch, log = console.log } = {}) {
  const base = env.SMOKE_BASE_URL?.trim()
  if (!base) throw new SmokeError('SMOKE_BASE_URL is not set.')
  const email = env.SMOKE_EMAIL?.trim()
  const { SMOKE_PASSWORD } = env
  if (!email !== !SMOKE_PASSWORD) throw new SmokeError('Set both SMOKE_EMAIL and SMOKE_PASSWORD, or neither.')

  const failures = []
  /** Runs one check. A failure is kept, so that one run shows everything that is wrong. */
  async function check(what, run) {
    try {
      await run()
      log(`ok    ${what}`)
    } catch (error) {
      const why = error instanceof SmokeError ? error.message : (error.cause?.message ?? error.message)
      failures.push(what)
      log(`FAIL  ${what}: ${why}`)
    }
  }
  const request = (path, options = {}) =>
    // A redirect is an answer, not something to follow: a sign-in would be sent along.
    fetchImpl(new URL(path, base), { redirect: 'manual', signal: AbortSignal.timeout(30_000), ...options })
  const signIn = (account) =>
    request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(account),
    })
  const expectStatus = (response, status) => {
    if (response.status !== status) throw new SmokeError(`answered ${response.status}, not ${status}`)
  }

  await check('the web app is served', async () => {
    const response = await request('/')
    expectStatus(response, 200)
    if (!(await response.text()).includes('<title>CM+ Project Control</title>')) throw new SmokeError('it is not the CM+ page')
  })
  await check('the api refuses a request without a token, with its security headers', async () => {
    const response = await request('/api/v1/projects')
    expectStatus(response, 401)
    if (response.headers.get('x-content-type-options') !== 'nosniff') throw new SmokeError('X-Content-Type-Options is missing')
  })
  await check('an unknown account cannot sign in', async () => expectStatus(await signIn(NOBODY), 401))
  if (email) {
    await check('the smoke-test account signs in and reads its projects', async () => {
      const response = await signIn({ email, password: SMOKE_PASSWORD })
      expectStatus(response, 200)
      const { accessToken } = await response.json()
      if (!accessToken) throw new SmokeError('the answer has no accessToken')
      expectStatus(await request('/api/v1/projects', { headers: { Authorization: `Bearer ${accessToken}` } }), 200)
    })
  } else {
    log('skip  signing in: SMOKE_EMAIL and SMOKE_PASSWORD are not set')
  }

  if (failures.length > 0) throw new SmokeError(`${failures.length} of the checks failed: ${failures.join('; ')}.`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  smokeTest(process.env).catch((error) => {
    console.error(error instanceof SmokeError ? `Error: ${error.message}` : error)
    process.exit(1)
  })
}
