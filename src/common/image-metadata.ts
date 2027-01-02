import exifr from 'exifr'

/** Metadata is optional: GIFs and other supported images may have no readable EXIF. */
export const readImageMetadata = async (image: Blob | ArrayBuffer) => {
  const buffer = image instanceof ArrayBuffer ? image : await image.arrayBuffer()
  const [metadata, gps] = await Promise.all([
    exifr.parse(buffer).catch(() => undefined),
    exifr.gps(buffer).catch(() => undefined),
  ])

  if (!metadata && !gps) return undefined

  return { ...(metadata ?? {}), ...(gps ?? {}) }
}

/** Read the device-backed file once and keep its original bytes and attributes in memory. */
export const prepareQueueImage = async (selected: File) => {
  if (!selected.size) throw new Error('The selected image is empty. Please select another image.')
  if (selected.size > 15 * 1024 * 1024) throw new Error('Image exceeds 15mb')

  let buffer: ArrayBuffer
  try {
    buffer = await selected.arrayBuffer()
    if (buffer.byteLength !== selected.size) throw new Error('Image size changed while reading')
  } catch (cause) {
    throw Object.assign(new Error('Could not read the selected image. Please select it again.'), {
      code: 'IMAGE_NOT_READABLE',
      cause,
    })
  }

  const file = new File([buffer], selected.name, {
    type: selected.type,
    lastModified: selected.lastModified,
  })
  return { file, metadata: await readImageMetadata(buffer) }
}
