const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')

function compile(source, filename) {
  const loaded = new Module(filename, module)
  loaded.paths = Module._nodeModulePaths(path.dirname(filename))
  loaded._compile(
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    filename,
  )
  return loaded.exports
}
const filename = path.resolve('src/common/submission-diagnostics.ts')
const loadDiagnostics = () => compile(fs.readFileSync(filename, 'utf8'), filename)
const diagnostics = loadDiagnostics()
const { getSubmissionContext, observeSubmissionStage } = diagnostics
const context = (extra = {}) =>
  getSubmissionContext({
    game: 'portland',
    action: 'addFoundTag',
    tag: { tagnumber: 42, foundPlayer: 'Rider' },
    playerId: 'player-42',
    currentTag: { tagnumber: 42, mysteryPlayer: 'Previous rider' },
    ...extra,
  })
const storage = () => {
  const values = new Map()
  return {
    getItem: (key) => values.get(key),
    setItem: (key, value) => values.set(key, value),
    values,
  }
}

test('first found upload uses submitted identity and round even before a queued tag exists', () => {
  const fields = context({
    queuedTag: {},
    tag: {
      tagnumber: 42,
      foundPlayer: 'Rider',
      foundImage: {
        name: 'photo.jpg',
        size: 2048,
        type: 'image/jpeg',
        lastModified: 1234,
        bytes: 'PRIVATE_IMAGE_BYTES',
      },
      passcode: 'PRIVATE_PASSCODE',
      gps: { lat: 45, long: -122 },
    },
  })
  assert.equal(fields.submission, 'portland-42--Rider')
  assert.equal(fields.playerId, 'player-42')
  const detail = JSON.parse(fields.context)
  assert.equal(detail.currentMysteryPlayer, 'Previous rider')
  assert.deepEqual(detail.foundImage, {
    name: 'photo.jpg',
    size: 2048,
    type: 'image/jpeg',
    lastModified: 1234,
  })
  assert.doesNotMatch(JSON.stringify(fields), /PRIVATE|gps/)
  const missing = context({ tag: {}, currentTag: {}, playerId: '', queuedTag: {} })
  assert.equal(missing.submission, 'portland-unknown-round--unknown-player')
  assert.doesNotMatch(missing.submission, /undefined|NaN/)
})

test('stages retain SDK status, returned failures and thrown browser errors without serializing HTTP credentials', async () => {
  const trail = []
  const record = (stage, details) => trail.push({ stage, ...details })
  const response = {
    success: false,
    error: 'player created previous round',
    status: 409,
    source: 'aws',
    data: { token: 'PRIVATE' },
  }
  assert.equal(
    await observeSubmissionStage('found:queue-tag', async () => response, record),
    response,
  )
  assert.equal(trail[1].status, 409)
  assert.equal(trail[1].error.message, response.error)
  const error = Object.assign(new Error('Network Error'), {
    code: 'ERR_NETWORK',
    config: { authorization: 'PRIVATE' },
  })
  await assert.rejects(
    observeSubmissionStage(
      'upload',
      async () => {
        throw error
      },
      record,
    ),
    error,
  )
  assert.equal(trail.at(-1).error.code, 'ERR_NETWORK')
  assert.doesNotMatch(JSON.stringify(trail), /PRIVATE|authorization/)
  assert.equal(
    await observeSubmissionStage(
      'upload',
      async () => true,
      () => {
        throw new Error('logger broken')
      },
    ),
    true,
  )
})

test('failures across reloads share a reference and successful retries send no telemetry', async () => {
  const saved = storage()
  const reports = []
  const send = async (fields) => reports.push(fields)
  const first = loadDiagnostics().createSubmissionAttempt(context(), send, saved)
  await first.started()
  assert.equal(reports.length, 0)
  await first.failed(new Error('Network Error'), 'found:queue-tag')
  const retry = loadDiagnostics().createSubmissionAttempt(context(), send, saved)
  await retry.started()
  await retry.failed('File could not be read', 'found:queue-tag')
  const third = loadDiagnostics().createSubmissionAttempt(context(), send, saved)
  await third.started()
  await third.succeeded()
  assert.deepEqual(
    reports.map((r) => r.event),
    ['error', 'error'],
  )
  assert.equal(new Set(reports.map((r) => r.correlationId)).size, 1)
  assert.equal(reports[1].previousAttemptId, reports[0].attemptId)
  assert.notEqual(reports[1].attemptId, reports[0].attemptId)
  assert.equal(reports.at(-1).attemptNumber, '2')
  const afterSuccess = loadDiagnostics().createSubmissionAttempt(context(), send, saved)
  await afterSuccess.started()
  await afterSuccess.succeeded()
  assert.equal(reports.length, 2)
})

test('blocked retries send nothing and different players, actions and rounds do not inherit failures', async () => {
  const saved = storage()
  const reports = []
  const create = (fields) =>
    loadDiagnostics().createSubmissionAttempt(fields, async (r) => reports.push(r), saved)
  await create(context()).failed('Network Error', 'upload')
  const retry = create(context())
  await retry.started()
  await retry.blocked('Upload delay is still active')
  assert.equal(reports.length, 1)
  for (const fields of [
    context({ playerId: 'other' }),
    context({ action: 'addMysteryTag' }),
    context({ tag: { tagnumber: 43, foundPlayer: 'Rider' } }),
  ]) {
    assert.equal(create(fields).retrying, false)
  }
  for (const [key, value] of saved.values)
    saved.values.set(
      key,
      JSON.stringify({ ...JSON.parse(value), updatedAt: Date.now() - 25 * 60 * 60 * 1000 }),
    )
  assert.equal(create(context()).retrying, false)
})

test('retry tracking uses player IDs and keeps missing-ID name fallbacks separate', async () => {
  const saved = storage()
  const reports = []
  const create = (fields) =>
    loadDiagnostics().createSubmissionAttempt(fields, async (r) => reports.push(r), saved)
  await create(context({ tag: { tagnumber: 42, foundPlayer: 'Dufault' } })).failed(
    'Network Error',
    'upload',
  )
  const renamed = create(context({ tag: { tagnumber: 42, foundPlayer: 'ConnorD' } }))
  assert.equal(renamed.retrying, true)
  await renamed.started()
  assert.equal(reports.length, 1)
  await renamed.failed('Network Error again', 'upload')
  assert.equal(reports[1].correlationId, reports[0].correlationId)
  assert.equal(reports[1].previousAttemptId, reports[0].attemptId)
  assert.equal(reports[1].attemptNumber, '2')
  assert.equal(reports[1].playerName, 'ConnorD')
  const anonymous = (name) => context({ playerId: '', tag: { tagnumber: 42, foundPlayer: name } })
  await create(anonymous('Anonymous one')).failed('Network Error', 'upload')
  assert.equal(create(anonymous('Anonymous two')).retrying, false)
})

test('matching player ID and fallback name values use distinct references', async () => {
  const saved = storage()
  const reports = []
  const create = (fields) =>
    loadDiagnostics().createSubmissionAttempt(fields, async (r) => reports.push(r), saved)
  const identified = context({ playerId: 'shared-value' })
  const missingId = context({ playerId: '', tag: { tagnumber: 42, foundPlayer: 'shared-value' } })
  await create(identified).failed('First failure', 'upload')
  assert.equal(create(missingId).retrying, false)
  await create(missingId).failed('Other failure', 'upload')
  assert.notEqual(reports[0].correlationId, reports[1].correlationId)
  assert.equal(create(identified).retrying, true)
})

test('saved retry references migrate from both legacy layouts without sending telemetry', async () => {
  for (const olderLayout of [false, true]) {
    const fields = context()
    const saved = storage()
    const scope = [fields.game, fields.action, fields.tagnumber]
    const reference = (parts) => `biketag:submission-diagnostics:${JSON.stringify(parts)}`
    const legacyKey = reference([
      ...scope,
      ...(olderLayout ? [fields.playerId, fields.playerName] : [fields.playerId]),
    ])
    const newKey = reference([...scope, 'player-id', fields.playerId])
    saved.setItem(
      legacyKey,
      JSON.stringify({
        correlationId: 'saved-reference',
        attemptNumber: 3,
        updatedAt: Date.now(),
        lastError: {
          attemptId: 'saved-attempt',
          message: 'Network Error',
          stage: 'upload',
          at: new Date().toISOString(),
        },
      }),
    )
    const reports = []
    const attempt = loadDiagnostics().createSubmissionAttempt(
      fields,
      async (r) => reports.push(r),
      saved,
    )
    assert.equal(attempt.retrying, true)
    await attempt.started()
    assert.equal(reports.length, 0)
    assert.equal(JSON.parse(saved.getItem(newKey)).correlationId, 'saved-reference')
    assert.equal(JSON.parse(saved.getItem(newKey)).attemptNumber, 4)
    await attempt.failed('Retry failed', 'upload')
    assert.equal(reports[0].correlationId, 'saved-reference')
    assert.equal(reports[0].previousAttemptId, 'saved-attempt')
    assert.equal(reports[0].attemptNumber, '4')
    attempt.dispose()
  }
})

test('an existing new-key state takes priority over legacy retries', async () => {
  const fields = context()
  const saved = storage()
  const scope = [fields.game, fields.action, fields.tagnumber]
  const reference = (parts) => `biketag:submission-diagnostics:${JSON.stringify(parts)}`
  const state = (id) => ({
    correlationId: id,
    attemptNumber: 2,
    updatedAt: Date.now(),
    lastError: {
      attemptId: id + '-attempt',
      message: 'Network Error',
      stage: 'upload',
      at: new Date().toISOString(),
    },
  })
  saved.setItem(reference([...scope, fields.playerId]), JSON.stringify(state('legacy')))
  const newKey = reference([...scope, 'player-id', fields.playerId])
  saved.setItem(newKey, JSON.stringify(state('current')))
  const reports = []
  const attempt = loadDiagnostics().createSubmissionAttempt(
    fields,
    async (r) => reports.push(r),
    saved,
  )
  await attempt.failed('Retry failed', 'upload')
  assert.equal(reports[0].correlationId, 'current')
  assert.equal(reports[0].previousAttemptId, 'current-attempt')
  attempt.dispose()
  // A present but stale new key must not resurrect a legacy failure either.
  saved.setItem(
    newKey,
    JSON.stringify({ ...state('expired'), updatedAt: Date.now() - 25 * 60 * 60 * 1000 }),
  )
  const expired = loadDiagnostics().createSubmissionAttempt(fields, async () => {}, saved)
  assert.equal(expired.retrying, false)
  expired.dispose()
})

test('visibility and progress stay bounded and local until failure, with visibility listeners disposed', async (t) => {
  const previousDocument = globalThis.document
  const document = new EventTarget()
  document.visibilityState = 'visible'
  globalThis.document = document
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  })
  const add = t.mock.method(document, 'addEventListener')
  const remove = t.mock.method(document, 'removeEventListener')
  const reports = []
  const saved = storage()
  const attempt = loadDiagnostics().createSubmissionAttempt(
    context(),
    async (r) => reports.push(r),
    saved,
  )
  await attempt.started()
  for (let i = 0; i < 100; i++) {
    document.visibilityState = i % 2 ? 'hidden' : 'visible'
    document.dispatchEvent(new Event('visibilitychange'))
    attempt.record('image:upload', { event: 'progress', loaded: i })
  }
  assert.equal(reports.length, 0)
  assert.doesNotMatch(JSON.stringify([...saved.values.values()]), /visibility|progress/)
  await attempt.failed('Network Error', 'image:upload')
  const events = JSON.parse(reports[0].diagnostics).events
  assert.equal(events.length, 40)
  assert.ok(events.some((e) => e.stage === 'visibility' && e.visibility === 'hidden'))
  assert.ok(events.some((e) => e.event === 'progress' && e.loaded === 99))
  attempt.dispose()
  assert.deepEqual(
    remove.mock.calls.map((call) => call.arguments),
    [add.mock.calls[0].arguments],
  )
})

test('storage denial falls back to memory and telemetry delivery failure never rejects the upload flow', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const unavailable = {
    getItem() {
      throw new Error('denied')
    },
    setItem() {
      throw new Error('denied')
    },
  }
  const create = (send) =>
    diagnostics.createSubmissionAttempt(context({ game: 'storage-denied' }), send, unavailable)
  await assert.doesNotReject(
    create(async () => {
      throw new Error('offline')
    }).failed('Network Error', 'upload'),
  )
  const reports = []
  const retry = create(async (r) => reports.push(r))
  assert.equal(retry.retrying, true)
  await retry.started()
  assert.equal(reports.length, 0)
})

function playHarness({ result = 'Network Error', ipError, notifyError } = {}) {
  const reports = [],
    notices = [],
    calls = []
  const createSubmissionAttempt = loadDiagnostics().createSubmissionAttempt
  const source = fs.readFileSync('src/views/Play.vue', 'utf8')
  const handler = source.slice(
    source.indexOf('function beginQueueAttempt('),
    source.indexOf('// created'),
  )
  const uploadInProgress = { value: false }
  const preservedImageStep = { value: null }
  const getPlayerTag = { value: {} }
  const deps = {
    createSubmissionAttempt,
    getSubmissionContext,
    observeSubmissionStage,
    uploadInProgress,
    preservedImageStep,
    getGameName: { value: 'portland' },
    getPlayerTag,
    getCurrentBikeTag: { value: { tagnumber: 42, mysteryPlayer: 'Previous' } },
    getPlayerId: { value: 'player-42' },
    getPlayerName: { value: 'Profile name' },
    getFormStep: { value: 'addFoundImage' },
    getGame: { value: { settings: {} } },
    getProfile: { value: {} },
    getGameNotices: { value: {} },
    queueError: { value: null }, // No DOM form is available during this first upload.
    sendNetlifyError: async (message, _form, fields) => reports.push({ message, ...fields }),
    sendNetlifyForm: async () => {
      calls.push('notify')
      if (notifyError) throw notifyError
      return new Response()
    },
    publicIp: async () => {
      if (ipError) throw ipError
      return '192.0.2.1'
    },
    getIPIsBanned: async () => false,
    getPlayerIsBanned: async () => false,
    localStorage: storage(),
    window: { sessionStorage: storage(), scrollTo() {} },
    history: {},
    debug() {},
    summarizeTagGps() {},
    t: (key) => key,
    toast: { open: (options) => notices.push(options) },
    store: {
      addFoundTag: async () => {
        calls.push('upload')
        return result
      },
      fetchCredentials: async () => {},
      fetchTags: async () => {
        calls.push('refresh-tags')
      },
      fetchQueuedTags: async () => {
        calls.push('refresh-queue')
      },
    },
  }
  const handlers = new Function(
    ...Object.keys(deps),
    handler + '\nreturn { onQueueSubmit, onImageReadError }',
  )(...Object.values(deps))
  const submission = {
    tag: { tagnumber: 42, foundPlayer: 'Rider', foundImage: { size: 99, type: 'image/jpeg' } },
    formAction: 'add-found-tag',
    formData: new FormData(),
    storeAction: 'addFoundTag',
  }
  return {
    submit: () => handlers.onQueueSubmit(submission),
    imageReadError: (error) =>
      handlers.onImageReadError({
        tag: submission.tag,
        storeAction: submission.storeAction,
        error,
      }),
    preservedImageStep,
    reports,
    notices,
    calls,
    uploadInProgress,
    store: deps.store,
  }
}

test('Play reports failures with identity and round, without extra dismissal or retry reports', async () => {
  const flow = playHarness()
  await flow.submit()
  assert.equal(flow.uploadInProgress.value, false)
  assert.equal(flow.reports[0].playerId, 'player-42')
  assert.equal(flow.reports[0].submission, 'portland-42--Rider')
  assert.equal(flow.reports[0].ip, '192.0.2.1')
  assert.equal(flow.reports[0].event, 'error')
  assert.equal(flow.reports.length, 1)
  await flow.submit()
  assert.deepEqual(
    flow.reports.slice(-2).map((r) => r.event),
    ['error', 'error'],
  )
})

test('a file selection failure is reported before credentials or signing, then correlated with a retry', async () => {
  const flow = playHarness()
  flow.imageReadError(new DOMException('The requested file could not be read', 'NotReadableError'))
  assert.equal(flow.calls.length, 0)
  assert.equal(flow.reports.length, 1)
  assert.equal(flow.reports[0].stage, 'image:read')
  const events = JSON.parse(flow.reports[0].diagnostics).events
  assert.equal(events.at(-1).error.name, 'NotReadableError')
  await flow.submit()
  assert.equal(flow.reports[1].correlationId, flow.reports[0].correlationId)
  assert.equal(flow.reports[1].previousAttemptId, flow.reports[0].attemptId)
})

test('Play preserves the image form while uploading and distinguishes failure after successful signing', async () => {
  const flow = playHarness()
  flow.store.addFoundTag = async (_tag, record) => {
    assert.equal(flow.preservedImageStep.value, 'addFoundImage')
    assert.equal(flow.uploadInProgress.value, true)
    record('image:sign-url', { event: 'started' })
    record('image:sign-url', { event: 'completed', status: 200 })
    return 'Failed to upload found image: The requested file could not be read'
  }
  await flow.submit()
  assert.equal(flow.reports[0].stage, 'image:prepare-upload')
  assert.equal(flow.preservedImageStep.value, null)
  assert.equal(flow.uploadInProgress.value, false)
})

test('Play catches public-IP and post-upload notification failures and always releases the spinner', async () => {
  const preflight = playHarness({ ipError: new Error('IP lookup failed') })
  await preflight.submit()
  assert.equal(preflight.reports[0].stage, 'public-ip')
  assert.equal(preflight.calls.length, 0)
  assert.equal(preflight.uploadInProgress.value, false)
  const notification = playHarness({ result: true, notifyError: new Error('HTTP 503') })
  await notification.submit()
  assert.deepEqual(notification.calls, ['upload', 'refresh-tags', 'refresh-queue', 'notify'])
  assert.equal(notification.reports[0].stage, 'notify-submission')
  assert.equal(notification.uploadInProgress.value, false)
})

test('Netlify helpers reject HTTP failures and retain explicit diagnostic fields without a DOM form', async (t) => {
  const source = fs.readFileSync('src/common/methods.ts', 'utf8')
  const helpers = compile(
    source.slice(
      source.indexOf('export const sendNetlifyError'),
      source.indexOf('export const GetQueryString'),
    ),
    path.resolve('src/common/test-netlify.ts'),
  )
  let sent
  t.mock.method(globalThis, 'fetch', async (_action, options) => {
    sent = options
    return new Response('', { status: 503 })
  })
  await assert.rejects(
    helpers.sendNetlifyError('Network Error', null, {
      playerId: 'player-42',
      submission: 'portland-42--Rider',
      diagnostics: '{"online":false}',
    }),
    /HTTP 503/,
  )
  const params = new URLSearchParams(sent.body)
  assert.equal(params.get('playerId'), 'player-42')
  assert.equal(params.get('diagnostics'), '{"online":false}')
  assert.equal(sent.keepalive, true)
  let successCalled = false
  let reported
  await helpers.sendNetlifyForm(
    'add-found-tag',
    '',
    () => {
      successCalled = true
    },
    (error) => {
      reported = error
    },
  )
  assert.equal(successCalled, false)
  assert.match(reported.message, /HTTP 503/)
})

test('Play keeps successful retries silent and suppresses duplicate submit clicks', async () => {
  const flow = playHarness()
  await flow.submit()
  flow.store.addFoundTag = async () => {
    flow.calls.push('upload')
    return true
  }
  await Promise.all([flow.submit(), flow.submit()])
  assert.deepEqual(
    flow.reports.map((r) => r.event),
    ['error'],
  )
  assert.equal(flow.calls.filter((c) => c === 'upload').length, 2)
  assert.equal(flow.uploadInProgress.value, false)
  const normal = playHarness({ result: true })
  await normal.submit()
  assert.equal(normal.reports.length, 0)
})

test('Netlify deploy-time form declares every field carried by submission diagnostics', async () => {
  const html = fs.readFileSync('index.html', 'utf8')
  const form = html.match(/<form name="post-tag-error"[\s\S]*?<\/form>/)[0]
  const declared = [...form.matchAll(/name="([^"]+)"/g)].map((m) => m[1])
  const reports = []
  const attempt = loadDiagnostics().createSubmissionAttempt(
    { ...context(), ip: '192.0.2.1' },
    async (r) => reports.push(r),
  )
  await attempt.failed('Network Error', 'found:queue-tag')
  for (const field of Object.keys(reports[0]))
    assert.ok(declared.includes(field), `Undeclared Netlify field: ${field}`)
})

test('upload credentials use SDK expiry and player checks even on first load', async (t) => {
  const { BikeTagClient } = require('biketag')
  const source = fs.readFileSync('src/store/index.ts', 'utf8')
  const action = source.slice(
    source.indexOf('async fetchCredentials('),
    source.indexOf('async FetchAllData('),
  )
  const actions = compile(
    `module.exports = (client, setTokenInCookie) => ({ ${action} })`,
    filename,
  )
  const now = Math.floor(Date.now() / 1000)
  const token = (p_id, exp = now + 600) =>
    `e30.${Buffer.from(JSON.stringify({ p_id, exp })).toString('base64url')}.sig`
  const valid = token('rider')
  for (const cached of [
    valid,
    undefined,
    token('other'),
    token('rider', now - 1),
    token(undefined),
  ]) {
    const client = new BikeTagClient({ game: 'demo', clientKey: 'key', clientToken: cached })
    const renew = t.mock.method(client, 'plainRequest', async ({ data }) => {
      assert.equal(data.p_id, 'rider')
      return { data: valid }
    })
    const { fetchCredentials } = actions(client, (token) => token)
    const store = { profile: { sub: 'rider' }, credentialsFetched: cached !== valid }
    assert.equal(await fetchCredentials.call(store), true)
    assert.equal(renew.mock.callCount(), cached === valid ? 0 : 1)
    assert.equal(client.config().biketag.clientToken, valid)
    renew.mock.mockImplementation(async () => {
      throw new Error('offline')
    })
    assert.equal(await fetchCredentials.call(store, true), true)
    assert.equal(renew.mock.callCount(), cached === valid ? 1 : 2)
  }
})

test('QueueFound closes its popover through the map model without removing DOM nodes', () => {
  const source = fs.readFileSync('src/components/QueueFound.vue', 'utf8')
  const submit = source.slice(
    source.indexOf('const onSubmit ='),
    source.indexOf('const setPlace ='),
  )
  assert.match(source, /<b-popover v-model="showMap"/)
  assert.match(submit, /showMap\.value = false/)
  assert.doesNotMatch(source, /document\.querySelector\(['"]\.popover['"]\)/)
})

test('both dequeue actions use the authenticated BikeTag adapter and refresh queue state', async (t) => {
  const { BikeTagClient } = require('biketag')
  const source = fs.readFileSync('src/store/index.ts', 'utf8')
  const actions = compile(
    `module.exports = (client, BikeTagClient, debug, BikeTagDefaults) => ({
      ${source.slice(source.indexOf('async fetchQueuedTags('), source.indexOf('fetchPlayers(cached', source.indexOf('async fetchQueuedTags(')))}
      ${source.slice(source.indexOf('async dequeueFoundTag('), source.indexOf('async addFoundTag('))}
    })`,
    filename,
  )
  const clientToken = `e30.${Buffer.from(
    JSON.stringify({
      p_id: 'rider',
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
  ).toString('base64url')}.sig`
  const client = new BikeTagClient({
    game: 'portland',
    clientToken,
    aws: { region: 'sfo2', accessKeyId: 'test', secretAccessKey: 'test' },
  })
  client.setGameContext({ name: 'portland', awsRegion: 'sfo2', settings: { 'data::aws': 'true' } })
  const send = t.mock.method(client.awsClient, 'send', async () => {
    throw Error('Unexpected AWS deletion')
  })
  const rider = {
    playerId: 'rider',
    tagnumber: 42,
    foundPlayer: 'Rider',
    mysteryPlayer: 'Rider',
    foundImageUrl: 'found.webp',
    mysteryImageUrl: 'mystery.webp',
  }
  const other = { playerId: 'other', foundImageUrl: 'other.webp' }
  const foundOnly = BikeTagClient.getters.getOnlyFoundTagFromTagData(rider)
  let queueData = [foundOnly, other]
  const requests = []
  client.fetcher.defaults.adapter = async (config) => {
    requests.push(config)
    return { status: 200, data: config.method === 'get' ? queueData : [true], headers: {}, config }
  }
  const state = {
    ...actions(client, BikeTagClient, () => {}, { store: 'test' }),
    profile: { sub: 'rider' },
    currentBikeTag: { tagnumber: 41 },
    playerTag: { ...rider },
    tagsInRound: [rider, other],
    async fetchCredentials() {
      return true
    },
    SET_QUEUED_TAG(tag = {}) {
      this.playerTag = tag
    },
    SET_QUEUED_TAG_STATE() {},
    SET_QUEUED_TAGS(tags) {
      this.tagsInRound = tags
      return tags
    },
    RESET_FORM_STEP_TO_FOUND() {},
    RESET_FORM_STEP_TO_MYSTERY() {},
  }
  assert.equal(await state.dequeueMysteryTag(), true)
  assert.deepEqual(state.tagsInRound, [foundOnly, other])
  assert.equal(state.playerTag.foundImageUrl, rider.foundImageUrl)
  assert.equal(state.playerTag.mysteryImageUrl, '')
  queueData = [other]
  assert.equal(await state.dequeueFoundTag(), true)
  assert.deepEqual(state.tagsInRound, [other])
  assert.deepEqual(state.playerTag, {})
  assert.equal(send.mock.callCount(), 0)
  assert.equal(requests.length, 4)
  for (const request of requests) {
    assert.equal(request.headers.get('authorization'), `JWT ${clientToken}`)
    const url = new URL(request.url)
    if (request.method === 'post') {
      assert.match(url.pathname, /\/delete$/)
    } else {
      assert.equal(request.method, 'get')
      assert.match(url.pathname, /\/queue$/)
      assert.equal(url.searchParams.get('reindex'), 'true')
    }
  }
  state.playerTag = { ...rider }
  state.fetchCredentials = async () => false
  for (const action of [state.dequeueFoundTag, state.dequeueMysteryTag])
    assert.equal(await action.call(state), 'Could not establish player credentials')
  assert.equal(requests.length, 4)

  state.fetchCredentials = async () => true
  queueData = [rider, other]
  assert.equal(await state.dequeueMysteryTag(), 'Mystery submission is still in the queue')
  assert.equal(await state.dequeueFoundTag(), 'Submission is still in the queue')
  queueData = null
  assert.equal(await state.dequeueFoundTag(), 'Tag deleted, but queue refresh failed')
  assert.deepEqual(state.tagsInRound, [rider, other])
  queueData = []
  assert.equal(await state.dequeueFoundTag(), true)
  assert.deepEqual(state.tagsInRound, [])
  assert.deepEqual(state.playerTag, {})
})
