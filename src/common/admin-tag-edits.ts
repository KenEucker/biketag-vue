import type { Tag } from 'biketag'

export const adminEditableFields = [
  'mysteryPlayer',
  'mysteryTime',
  'hint',
  'foundPlayer',
  'foundTime',
  'foundLocation',
  'gps',
] as const

export type AdminTagChanges = Partial<Pick<Tag, (typeof adminEditableFields)[number]>>

// Preserve spaces within names while removing accidental whitespace at the edges.
export const normalizePlayerName = (name: string) => name.trim()

/** Link only matching, nonempty credits. Independent historical credits remain untouched. */
export function planAdminTagEdits(
  tag: Tag,
  previous: Tag | undefined,
  next: Tag | undefined,
  changes: AdminTagChanges,
): { tagnumber: number; changes: AdminTagChanges }[] {
  const patches = new Map<number, AdminTagChanges>()
  const add = (number: number, patch: AdminTagChanges) =>
    patches.set(number, { ...patches.get(number), ...patch })
  const normalized = { ...changes }
  for (const field of ['mysteryPlayer', 'foundPlayer'] as const) {
    if (typeof normalized[field] === 'string')
      normalized[field] = normalizePlayerName(normalized[field])
  }
  const changed = Object.fromEntries(
    adminEditableFields
      .filter(
        (field) =>
          normalized[field] !== undefined &&
          JSON.stringify(normalized[field]) !== JSON.stringify(tag[field]),
      )
      .map((field) => [field, normalized[field]]),
  ) as AdminTagChanges
  if (Object.keys(changed).length) add(tag.tagnumber, changed)
  if (
    changed.mysteryPlayer !== undefined &&
    tag.mysteryPlayer?.trim() &&
    previous?.foundPlayer != null &&
    normalizePlayerName(previous.foundPlayer) === normalizePlayerName(tag.mysteryPlayer)
  ) {
    add(previous.tagnumber, { foundPlayer: changed.mysteryPlayer })
  }
  if (
    changed.foundPlayer !== undefined &&
    tag.foundPlayer?.trim() &&
    next?.mysteryPlayer != null &&
    normalizePlayerName(next.mysteryPlayer) === normalizePlayerName(tag.foundPlayer)
  ) {
    add(next.tagnumber, { mysteryPlayer: changed.foundPlayer })
  }
  return Array.from(patches, ([tagnumber, changes]) => ({ tagnumber, changes }))
}

export const tagEditFingerprint = (tag?: Tag | null) =>
  tag ? JSON.stringify([tag.tagnumber, ...adminEditableFields.map((field) => tag[field])]) : null
