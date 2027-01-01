const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')

function load(file, dependencies = {}, source) {
  const filename = path.resolve(file)
  const loaded = new Module(filename, module)
  loaded.paths = Module._nodeModulePaths(path.dirname(filename))
  const originalRequire = loaded.require.bind(loaded)
  loaded.require = (name) => dependencies[name] ?? originalRequire(name)
  loaded._compile(
    ts.transpileModule(source ?? fs.readFileSync(filename, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    }).outputText,
    filename,
  )
  return loaded.exports
}

const { createHash } = require('node:crypto')
const { jwtVerify } = require('jose')
const { PlayerClient, configurePlayerAuthorization } = load('src/common/player-client.ts')
const guest = 'c1969260-d5c5-47f0-b1a6-d1a1116e6335'
const account = 'google-oauth2|rider'

test('issue 24-hour player credentials only for a guest UUID or the verified Auth0 subject', async (t) => {
  const previous = process.env
  process.env = { ...previous, HOST_KEY: 'test', A_DOMAIN: 'accounts.example.test' }
  t.after(() => {
    process.env = previous
  })
  const authorize = load('functions/authorize.mts', {
    './common': {
      acceptCorsHeaders: () => ({}),
      getPayloadOpts: (req) => req.json(),
      log() {},
      HttpStatusCode: { Ok: 200, Unauthorized: 401, InternalServerError: 500 },
    },
  }).default
  const userinfo = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://accounts.example.test/userinfo')
    assert.equal(options.headers.authorization, 'Bearer access')
    return Response.json({ sub: account })
  })
  const issue = (p_id, authorization) =>
    authorize(
      new Request('https://demo.example.test/api/authorize', {
        method: 'POST',
        headers: { host: 'demo.example.test', ...(authorization ? { authorization } : {}) },
        body: JSON.stringify({
          p_id,
          client_id: 'example.test',
          client_assertion: createHash('sha256').update('example.testtest').digest('hex'),
          grant_type: 'biketag_origin_assertion',
        }),
      }),
    )
  const verify = async (id, auth) => {
    const response = await issue(id, auth)
    assert.equal(response.status, 200)
    const { payload } = await jwtVerify(
      await response.text(),
      createHash('sha256').update('test').digest(),
    )
    assert.equal(payload.exp - payload.iat, 86400)
    assert.equal(payload.p_id, id)
    return payload.sub
  }
  assert.equal(await verify(undefined), undefined)
  assert.equal(await verify(guest), undefined)
  assert.equal((await issue(account)).status, 401)
  assert.equal(userinfo.mock.callCount(), 0)
  assert.equal(await verify(account, 'Bearer access'), account)
  assert.equal((await issue('other', 'Bearer access')).status, 403)
  userinfo.mock.mockImplementation(async () => new Response(null, { status: 401 }))
  assert.equal((await issue(account, 'Bearer expired')).status, 401)
})

test('only the API credential request receives the signed-in access token', async () => {
  const host = 'https://demo.example.test/api'
  configurePlayerAuthorization(host + '/authorize', async (id) =>
    id === account ? 'access' : undefined,
  )
  const client = new PlayerClient({ game: 'demo', host, clientKey: 'key' })
  const requests = []
  client.plainFetcher.defaults.adapter = async (config) => {
    requests.push(config)
    const p_id = JSON.parse(config.data).p_id
    const claims = Buffer.from(
      JSON.stringify({ p_id, exp: Math.floor(Date.now() / 1000) + 60 }),
    ).toString('base64url')
    return { status: 200, data: `header.${claims}.signature`, config }
  }
  await client.fetchCredentials('player-id ' + account)
  await client.fetchCredentials('player-id ' + guest)
  await client.plainRequest({
    url: 'https://storage.example.test/photo',
    method: 'PUT',
    data: { p_id: account, grant_type: 'biketag_origin_assertion' },
  })
  assert.deepEqual(
    requests.map((r) => r.headers.get('Authorization')),
    ['Bearer access', undefined, undefined],
  )
})

test('a failed credential request is retried and logout clears the SDK identity', async (t) => {
  const originalWindow = global.window
  const originalStorage = global.localStorage
  global.window = { location: new URL('https://demo.example.test') }
  global.localStorage = { getItem: () => null }
  t.after(() => {
    global.window = originalWindow
    global.localStorage = originalStorage
  })
  let sdk
  class TestClient extends PlayerClient {
    constructor(config) {
      super(config)
      sdk = this
    }
  }
  const { initBikeTagStore, useBikeTagStore } = load('src/store/index.ts', {
    '../common/player-client': { PlayerClient: TestClient },
    '../common/upload-recovery': {},
    '../common/submission-diagnostics': {},
    pinia: { defineStore: (_, opts) => opts },
    '../common': {
      BikeTagEnv: {},
      BikeTagDefaults: { store: 'test' },
      getDomainInfo: () => ({ subdomain: 'demo' }),
      getApiUrl: () => '/api',
      getTokenFromCookie: () => '',
      getQueryParam: () => undefined,
      getBikeTagClientOpts: () => ({ game: 'demo', clientKey: 'key' }),
      debug() {},
      setTokenInCookie: (token) => token,
      setProfileCookie() {},
      getProfileFromCookie: () => ({ sub: guest }),
    },
  })
  initBikeTagStore()
  const store = {
    ...useBikeTagStore.actions,
    profile: { sub: account },
    auth0Token: 'session',
    credentialsFetched: false,
  }
  let attempts = 0
  sdk.plainFetcher.defaults.adapter = async (config) => {
    if (++attempts === 1) throw new Error('offline')
    const claims = Buffer.from(
      JSON.stringify({ p_id: account, exp: Math.floor(Date.now() / 1000) + 60 }),
    ).toString('base64url')
    return { status: 200, config, data: `header.${claims}.signature` }
  }
  assert.equal(await store.fetchCredentials(), false)
  assert.equal(store.credentialsFetched, false)
  assert.equal(await store.fetchCredentials(), true)
  assert.equal(await store.fetchCredentials(), true)
  assert.equal(attempts, 2)
  assert.equal(sdk.config().biketag.clientPlayerId, account)
  await store.setProfile()
  assert.equal(store.profile.sub, guest)
  assert.equal(store.token, '')
  assert.equal(sdk.config().biketag.clientPlayerId, undefined)
  assert.equal(sdk.config().biketag.clientToken, undefined)
})

test('a generic JWT and omitted request player cannot authorize a queue upload', async () => {
  const authorize = load('functions/token.mts', {
    biketag: {
      BikeTagClient: class {
        async getGame() {
          return { data: { awsRegion: 'sfo2' } }
        }
        async fetchSignedUrl() {
          return { success: true, data: 'signed', status: 200 }
        }
      },
    },
    './common/constants': { HttpStatusCode: { Unauthorized: 401, Forbidden: 403, Ok: 200 } },
    './common': {
      log() {},
      acceptCorsHeaders: () => ({}),
      getBikeTagClientOpts: () => ({ aws: {}, game: 'demo' }),
      getProfileAuthorization: async () => ({}),
      getPayloadAuthorization: async () => ({ type: 'jwt', isValid: true, profile: {} }),
    },
  }).default
  const response = await authorize(
    new Request('https://demo.example.test/api/token', {
      method: 'POST',
      body: JSON.stringify({
        game: 'demo',
        key: 'queue/demo-tag-1.jpg',
        contentType: 'image/jpeg',
      }),
    }),
  )
  assert.equal(response.status, 403)
})
