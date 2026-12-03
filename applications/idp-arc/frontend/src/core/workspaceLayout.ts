/**
 * Where a run's files go in the workspace: the only place these folder names are set. OSB uses the
 * paths it is given.
 *
 *   <protocol id>/run-<protocol id>-<UTC timestamp>/
 *     <repo>-<ref>/    the protocol's code, imported for this run and removed by the run task
 *     inputs/          the upload; the notebooks' INPUT_DIR (or its one folder: uploadRoot)
 *     outputs/         what the notebooks write; their OUTPUT_DIR
 *     notebooks/       the executed notebooks, only if all passed ┐
 *                      (else notebooks.failed/)                   │ written by the run task
 *     run.log                                                     ┘
 */

/** The upload; passed to the notebooks as INPUT_DIR. */
const INPUTS_DIR = 'inputs'
/** What the notebooks write; passed to them as OUTPUT_DIR. */
const OUTPUTS_DIR = 'outputs'
/** The executed notebooks: the run task leaves them here only if every notebook passed. */
const NOTEBOOKS_DIR = 'notebooks'
/** Assumed from OSB's run task (run.sh): a failed run's executed notebooks are in `<NOTEBOOKS_DIR>.failed`. */
const FAILED_SUFFIX = '.failed'
/** The run task's log. */
const LOG_FILE = 'run.log'

/**
 * The folder an uploaded zip's files are all in, relative to the zip's top ('' if none), from the
 * names its table of contents lists. OSB unzips the upload into `inputs/` as it is, so a zip made by
 * zipping a folder (the usual way) leaves the files in `inputs/<folder>/`, where notebooks that read
 * the files directly in INPUT_DIR find nothing: INPUT_DIR is this folder instead. Folders nested
 * alone are followed down. Not counted: folder entries, the README.md the upload carries at its top
 * (withReadme), macOS's `__MACOSX/` and hidden files.
 */
export function uploadRoot(names: string[]): string {
  let files = names.filter((n) => !n.endsWith('/') && n !== 'README.md'
    && !n.split('/').some((part) => part === '__MACOSX' || part.startsWith('.')))
  const root: string[] = []
  while (files.length && files.every((n) => n.includes('/'))) {
    const top = files[0].slice(0, files[0].indexOf('/'))
    if (!files.every((n) => n.startsWith(`${top}/`))) break
    root.push(top)
    files = files.map((n) => n.slice(top.length + 1))
  }
  return root.join('/')
}

/** A UTC time as a folder name: no `:` (not allowed on Windows or in macOS Finder); sorts in order. */
export function utcStamp(at: Date): string {
  return at.toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-')
}

export function workspaceLayout(protocolId: string, startedAt: Date) {
  const run = `${protocolId}/run-${protocolId}-${utcStamp(startedAt)}`
  return {
    run,
    inputs: `${run}/${INPUTS_DIR}`,
    outputs: `${run}/${OUTPUTS_DIR}`,
    notebooks: `${run}/${NOTEBOOKS_DIR}`,
    failedNotebooks: `${run}/${NOTEBOOKS_DIR}${FAILED_SUFFIX}`,
    log: `${run}/${LOG_FILE}`,
  }
}
