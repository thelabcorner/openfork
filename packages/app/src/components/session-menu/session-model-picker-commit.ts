/**
 * The composer model selector has two distinct commit semantics.
 *
 * Its normal use persists the selected model for the next chat prompt.
 * A maintenance action reuses the exact same selector UI, but must deliver
 * its selection to the action without mutating any persistent prompt state.
 */
export function commitSessionModelChoice<T>(input: {
  selected: T | undefined
  onActionSelect?: (model: T) => void
  persist: (selected: T | undefined) => void
  onPersist?: (selected: T | undefined) => void
}) {
  if (input.onActionSelect) {
    if (input.selected !== undefined) input.onActionSelect(input.selected)
    return
  }
  input.persist(input.selected)
  input.onPersist?.(input.selected)
}
