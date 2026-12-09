/**
 * The updater runner's entry file name, in a module with no imports and no
 * side effects: the runner entry and its launch verification need it before
 * the closure is authenticated, so nothing else may load with it.
 */
export const UPDATE_APPLY_RUNNER_ENTRY_FILE = "update-apply-runner-entry.js";
