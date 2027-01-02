import { onScopeDispose, ref, shallowRef } from 'vue'
import { prepareQueueImage } from './image-metadata'

/** Own the selected image for the lifetime of the queue form, independent of the file input. */
export function useQueueImage() {
  const image = shallowRef<File>()
  const preview = ref('')
  const readingImage = ref(false)
  let selection = 0

  const clear = () => {
    image.value = undefined
    if (preview.value) URL.revokeObjectURL(preview.value)
    preview.value = ''
  }

  const selectImage = async (
    input: HTMLInputElement,
    validate: (metadata: Awaited<ReturnType<typeof prepareQueueImage>>['metadata']) => void,
  ) => {
    const selected = input.files?.[0]
    if (!selected) return
    const current = ++selection
    clear()
    readingImage.value = true
    try {
      const prepared = await prepareQueueImage(selected)
      if (current !== selection) return
      validate(prepared.metadata)
      preview.value = URL.createObjectURL(prepared.file)
      image.value = prepared.file
      return prepared
    } catch (error) {
      if (current !== selection) return
      throw error
    } finally {
      if (current === selection) {
        // The input is no longer needed, and the same photo can be selected again on error.
        input.value = ''
        readingImage.value = false
      }
    }
  }

  onScopeDispose(() => {
    ++selection
    clear()
  })

  return { image, preview, readingImage, selectImage }
}
