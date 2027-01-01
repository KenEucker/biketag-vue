import { RoundPublicationError, withRoundPublicationLock } from './common/round-publication'
import { BikeTagClient, type Game, type Tag } from 'biketag'
import {
  acceptCorsHeaders,
  getBikeTagClientOpts,
  getGameStorageSlug,
  getImageSource,
  getProfileAuthorization,
  requireGlobalAdmin,
} from './common'
import {
  adminEditableFields,
  planAdminTagEdits,
  tagEditFingerprint,
  type AdminTagChanges,
} from '../src/common/admin-tag-edits'

export default async function handler(req: Request) {
  const headers = {
    ...acceptCorsHeaders(),
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  }
  const respond = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers })
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers })
  if (req.method !== 'POST') return respond({ error: 'Method not allowed' }, 405)

  try {
    const profile = await getProfileAuthorization(req)
    if (!requireGlobalAdmin(profile)) return respond({ error: 'Admin access required' }, 403)
    const payload = await req.json().catch(() => null)
    const { action, tagnumber } = payload ?? {}
    if (!['load', 'save'].includes(action) || !Number.isSafeInteger(tagnumber) || tagnumber < 1)
      return respond({ error: 'Select a valid tag number and action' }, 400)

    const opts = getBikeTagClientOpts(req, true)
    if (!opts.game) return respond({ error: 'Open this page from a game site' }, 400)
    const client = new BikeTagClient(opts)
    const game = (await client.game(opts.game, { source: 'sanity', concise: true })) as Game
    if (!game?.name) return respond({ error: 'Game not found' }, 404)
    if (getImageSource(game) !== 'aws' || !game.awsRegion)
      return respond({ error: 'Historical editing currently requires AWS image storage' }, 400)
    const slug = getGameStorageSlug(game, opts.game)
    client.config(getBikeTagClientOpts(req, true, false, game), false, true)
    const options = {
      source: 'aws' as const,
      folder: 'main',
      hash: game.mainhash,
      cached: false,
      resize: false,
    }
    const edit = async () => {
      const latest = await client.getTag({ game: slug }, options)
      const lastNumber = (latest.data as Tag | null)?.tagnumber
      if (!latest.success || !lastNumber)
        return respond({ error: 'Unable to load current tag' }, 502)
      if (tagnumber > lastNumber) return respond({ error: `Tag #${tagnumber} not found` }, 404)
      const numbers = [
        tagnumber,
        ...(tagnumber > 1 ? [tagnumber - 1] : []),
        ...(tagnumber < lastNumber ? [tagnumber + 1] : []),
      ]
      const result = await client.getTags(
        { game: slug, tagnumbers: numbers, folder: 'main', reindex: false },
        options,
      )
      if (!result.success || !Array.isArray(result.data))
        return respond({ error: 'Unable to load tags' }, 502)
      const tags = result.data as Tag[]
      const tag = tags.find((t) => t.tagnumber === tagnumber)
      if (!tag) return respond({ error: `Tag #${tagnumber} not found` }, 404)
      const previous = tags.find((t) => t.tagnumber === tagnumber - 1)
      const next = tags.find((t) => t.tagnumber === tagnumber + 1)
      if (action === 'load') return respond({ tag, previous, next })

      const input = payload.changes
      if (
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input) ||
        Object.keys(input).some((key) => !adminEditableFields.includes(key as any))
      )
        return respond({ error: 'Invalid tag fields' }, 400)
      for (const [field, value] of Object.entries(input)) {
        if (field.endsWith('Time')) {
          if (!Number.isSafeInteger(value) || (value as number) < 0)
            return respond({ error: `${field} must be Unix seconds` }, 400)
        } else if (field === 'gps') {
          const gps = value as Tag['gps']
          if (
            !gps ||
            !Number.isFinite(gps.lat) ||
            Math.abs(gps.lat) > 90 ||
            !Number.isFinite(gps.long) ||
            Math.abs(gps.long) > 180 ||
            (gps.alt !== undefined && !Number.isFinite(gps.alt))
          )
            return respond({ error: 'Invalid GPS coordinates' }, 400)
        } else if (typeof value !== 'string')
          return respond({ error: `${field} must be text` }, 400)
      }
      // Reject stale edits, including changes to linked credits since the editor loaded.
      const snapshot = payload.snapshot
      if (
        !snapshot ||
        snapshot.tag !== tagEditFingerprint(tag) ||
        snapshot.previous !== tagEditFingerprint(previous) ||
        snapshot.next !== tagEditFingerprint(next)
      )
        return respond({ error: 'Tags changed since loading. Reload before saving.' }, 409)
      const patches = planAdminTagEdits(tag, previous, next, input as AdminTagChanges)
      const completed: number[] = []
      for (const patch of patches) {
        const update = await client.updateTag(
          {
            game: slug,
            tagnumber: patch.tagnumber,
            metadataOnly: true,
            ...patch.changes,
          } as any,
          options,
        )
        if (!update.success) {
          console.error('[admin-tag-edit] Update failed', {
            tag: patch.tagnumber,
            error: update.error,
            completed,
          })
          return respond(
            {
              error: `Update failed for #${patch.tagnumber}: ${update.error || 'unknown error'}. Reload and verify affected tags.`,
              completed,
            },
            502,
          )
        }
        completed.push(patch.tagnumber)
      }
      return respond({ completed })
    }
    // Adjacent edits share the main index. Hold the publication lock from read through write.
    return action === 'save' ? await withRoundPublicationLock(slug, edit) : await edit()
  } catch (error) {
    if (error instanceof RoundPublicationError)
      return respond({ error: error.message }, error.status)
    console.error('[admin-tag-edit] Request failed', error)
    return respond({ error: 'Edit failed. Reload and verify the tag before retrying.' }, 500)
  }
}
