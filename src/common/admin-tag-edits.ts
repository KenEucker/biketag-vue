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
  const changed = Object.fromEntries(
    adminEditableFields
      .filter(
        (field) =>
          changes[field] !== undefined &&
          JSON.stringify(changes[field]) !== JSON.stringify(tag[field]),
      )
      .map((field) => [field, changes[field]]),
  ) as AdminTagChanges
  if (Object.keys(changed).length) add(tag.tagnumber, changed)
  if (
    changed.mysteryPlayer !== undefined &&
    tag.mysteryPlayer &&
    previous?.foundPlayer === tag.mysteryPlayer
  ) {
    add(previous.tagnumber, { foundPlayer: changed.mysteryPlayer })
  }
  if (
    changed.foundPlayer !== undefined &&
    tag.foundPlayer &&
    next?.mysteryPlayer === tag.foundPlayer
  ) {
    add(next.tagnumber, { mysteryPlayer: changed.foundPlayer })
  }
  return Array.from(patches, ([tagnumber, changes]) => ({ tagnumber, changes }))
}

export const tagEditFingerprint = (tag?: Tag | null) =>
  tag ? JSON.stringify([tag.tagnumber, ...adminEditableFields.map((field) => tag[field])]) : null
