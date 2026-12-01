import type { IAuthClient } from '../ports/IAuthClient'
import type { IObjectStore, StoredObject } from '../ports/IObjectStore'
import { RUN_STEP, type RunCheckpoint, type RunStep, type RunStepId } from '../types'
import type { IWorkspaceApi, WorkspaceResourceState } from '../ports/IWorkspaceApi'
import { formatBytes } from '../formatBytes'
import { inputFileProblem } from '../inputFormats'
import type { BidsConfig } from '../bids/convert'
import { parseRepoZipUrl, repoPage } from '../protocolRepo'
import { RUN_SETTINGS } from '../runSettings'
import { DONE_EARLIER, UserFacingError, userMessage } from '../userMessages'
import { uploadRoot, workspaceLayout } from '../workspaceLayout'
import { readZipIndex } from '../zipStream'
import { inStep, pollUntil, RunProgress, type OnRunState } from './runProgress'

export type { OnRunState } from './runProgress'

/** The protocols.json fields a run needs. */
export interface RunProtocolDefinition {
  /** Stable id: tags the workspace, names the upload's prefix and the results folder. */
  id: string
  name: string
  /** GitHub codeload zip of the protocol's repository. */
  repoZipUrl?: string
  /** Repository-relative folder of the notebooks. */
  notebooksDir?: string
  /** Overrides REPOSITORY_SETUP's requirements file, PYTHONPATH folders and install candidates. */
  requirements?: string
  pythonPath?: string[]
  install?: string[]
  inputFormats?: string[]
  /** The image the notebooks run in (their environment): an OSB application's name (e.g. `netpyne`)
   *  or an image reference from a registry OSB allows. Without it, OSB's default (JupyterLab). */
  image?: string
  /** The protocol's MAABCD dandiset on the DANDI instance in use (protocols.json
   *  `maabcdAggregateDandisets`), which each upload is also copied into (through OSB). Empty or
   *  absent: no MAABCD copy. */
  maabcdAggregateDandisetId?: string
  /** What the task is: the BIDS dataset's description. */
  description?: string
  /** How the researcher's spreadsheets become BIDS. */
  bids: BidsConfig
}

export interface RunProtocolInput {
  protocol: RunProtocolDefinition
  /** The researcher's data; without it the notebooks run on the repository's example data. */
  file?: File | null
  /** Existing workspace to use; a new one, tagged with the protocol, is created when undefined. */
  workspaceId?: number
  /** Name for the workspace created when `workspaceId` is undefined. */
  workspaceName: string
  /** The researcher's EMBER-DANDI dandiset to upload into; undefined creates one. The bucket
   *  ignores it. */
  dandisetId?: string
  /** Name for the dandiset created when `dandisetId` is undefined; the protocol's name when empty. */
  dandisetName?: string
  /** The researcher's OSB name: the author of the BIDS dataset when their EMBER-DANDI account has none. */
  researcher?: string
  /** Also upload into the protocol's MAABCD dandiset, when it has one (the default). */
  shareWithMaabcd?: boolean
  /** From an earlier attempt that stopped: the run carries on from there when canResume allows. */
  resume?: RunCheckpoint
  /** A checklist as last shown: only its failed non-blocking steps run again, on it (their Retry). */
  retryNonBlockingOf?: RunStep[]
}

/** Steps whose failure doesn't stop the run: each has a Retry of its own, any time. */
export const isNonBlocking = (id: RunStepId) => id === RUN_STEP.maabcd

/** Names a file well enough to tell it is the same one again: name, size, last modified. */
export function fileKey(file?: File | null): string | null {
  return file ? `${file.name}|${file.size}|${file.lastModified}` : null
}

/**
 * Whether a checkpoint applies to this attempt: same protocol, same file, same sharing choice, and
 * the same dandiset and workspace (or the ones that attempt itself created). Otherwise the run
 * starts over, rather than carry on with another file's upload or another dandiset.
 */
export function canResume(checkpoint: RunCheckpoint | undefined, input: RunProtocolInput): checkpoint is RunCheckpoint {
  if (!checkpoint) return false
  const sameDandiset = input.dandisetId === checkpoint.dandisetChoice
    || (!!input.dandisetId && input.dandisetId === checkpoint.stored?.dandisetId)
  const sameWorkspace = input.workspaceId === undefined || checkpoint.workspaceId === undefined
    || input.workspaceId === checkpoint.workspaceId
  // After a reload there is no file; the upload is all it was needed for.
  const sameFile = checkpoint.fileKey === fileKey(input.file) || (!input.file && !!checkpoint.stored)
  return checkpoint.protocolId === input.protocol.id
    && sameFile
    && checkpoint.shareWithMaabcd === (input.shareWithMaabcd !== false)
    && sameDandiset && sameWorkspace
}

/**
 * How a protocol repository sets up its environment, as agreed with the protocol authors (30 Sep):
 * a requirements file at the root, `scripts/` on PYTHONPATH, and `scripts/` installed by its
 * install.py, else as a package. OSB applies whichever of these the repository has; a protocol can
 * override each in protocols.json.
 */
const REPOSITORY_SETUP = {
  requirements: 'requirements.txt',
  pythonPath: ['scripts'],
  /** Candidates; OSB uses the first the repository has. */
  install: ['scripts/install.py', 'scripts/setup.py', 'scripts/pyproject.toml'],
}

/** The folder a zip upload's files are all in (uploadRoot); '' for any other file, or a zip that
 *  can't be read (the notebooks then read `inputs/`, as before). */
async function uploadFolderOf(file: File): Promise<string> {
  if (!file.name.toLowerCase().endsWith('.zip')) return ''
  try {
    const index = await readZipIndex(file)
    return index ? uploadRoot(index.names) : ''
  } catch {
    return ''
  }
}

/** Checkpoint fields that make the next attempt import into a new run folder. */
const NEW_RUN_FOLDER: Partial<RunCheckpoint> = { runFolderAt: undefined, repoImported: false, dataImported: false, submitted: undefined }

const STEPS = [
  { id: RUN_STEP.upload, label: 'Upload your file' },
  { id: RUN_STEP.maabcd, label: 'Share with the MAABCD consortium' },
  { id: RUN_STEP.workspace, label: 'Get the workspace ready' },
  { id: RUN_STEP.repo, label: 'Import the analysis code' },
  { id: RUN_STEP.data, label: 'Import your data' },
  { id: RUN_STEP.imports, label: 'Wait for the imports to finish' },
  { id: RUN_STEP.run, label: 'Run the notebooks' },
]

/** Not part of the run: the dialog adds it once the researcher publishes the dandiset. */
export const PUBLISH_STEP = { id: RUN_STEP.doi, label: 'Publish your dandiset' }
/** PUBLISH_STEP's label while it runs. */
export const PUBLISHING_LABEL = 'Publishing your dandiset'

/**
 * Runs a protocol on the researcher's data. Before anything moves, the protocol and the file are
 * checked; then, one step per entry in STEPS:
 *
 *   1. Upload through IObjectStore (EMBER-DANDI or the public bucket); OSB imports from the URL
 *      it returns. It goes first, so a failed upload leaves no empty workspace behind.
 *   2. Workspace: the selected one, or a new one tagged `maabcd:<protocol id>`.
 *   3. Import the repository and
 *   4. import the data, both through OSB (`POST /workspaceresource`) into this run's own folder
 *      (workspaceLayout): the code fresh for every run, the upload in its data/ (a zip is unpacked
 *      there).
 *   5. Wait for the imports: done when `GET /workspace/{id}` lists no pending resource in this
 *      run's folder and no "Importing resources" placeholder. (Not "every resource is `a`": OSB's scan only indexes
 *      .nwb/.npjson/.ipynb, and drops other resources once copied.) They worked if the scan then
 *      lists notebooks in this run's notebooks folder; the data file isn't listed, so it can't be
 *      checked this way. Those notebooks, in byte order of their names, are what step 6 runs.
 *   6. Run the notebooks in OSB's Argo task (`POST /workspace/{id}/run`): IDP says which, in what
 *      order, where the input goes, how to set up the environment (REPOSITORY_SETUP) and which
 *      folders are the results; OSB only carries it out. The results go to the run's folder, and
 *      the run task removes the code once it has copied it (discard_repo). It is followed, like the
 *      imports, through `GET /workspace/{id}`'s placeholder: that shows when it ends. Whether it
 *      succeeded is in which folder its executed notebooks are then listed.
 *
 * No lab server is started: the imports and the run are OSB's own Argo workflows, and their
 * affinity to the workspace is met by their own pods (verified 5 Oct on a never-opened workspace).
 *
 * Every state reports a checkpoint of what is done. Given back on a retry (`resume`), the run
 * skips those steps: the upload (or the copies of it already made), the workspace, and the imports
 * into the same run folder. If waiting for the imports fails, the folder's contents are in doubt,
 * so the next attempt imports into a new one. Submitted notebooks are followed to their end, even
 * after a reload; once that end is seen, a retry is a new run of them, in a new folder.
 */
export function createRunProtocolUseCase(
  auth: Pick<IAuthClient, 'getToken' | 'tokenParsed'>,
  workspaceApi: IWorkspaceApi,
  objectStore: IObjectStore,
) {
  const token = (minValidity = 30) => auth.getToken(minValidity)
  // The MAABCD copy is a step only where the store makes one: EMBER-DANDI, not the bucket.
  const steps = STEPS.filter((s) => s.id !== RUN_STEP.maabcd || !!objectStore.shareWithMaabcd)

  return async function runProtocol(input: RunProtocolInput, report: OnRunState, abortRef?: { current: boolean }): Promise<void> {
    const { protocol, file, retryNonBlockingOf } = input
    const progress = new RunProgress(report, retryNonBlockingOf ?? steps.map((s) => ({ ...s, state: 'pending' })), input.workspaceId)
    const stopped = () => !!abortRef?.current
    const checkpoint: RunCheckpoint = canResume(input.resume, input)
      ? { ...input.resume }
      : { protocolId: protocol.id, fileKey: fileKey(file), dandisetChoice: input.dandisetId, shareWithMaabcd: input.shareWithMaabcd !== false }
    const hasData = !!file || !!checkpoint.stored
    const save = (patch: Partial<RunCheckpoint>) => {
      Object.assign(checkpoint, patch)
      progress.checkpoint = { ...checkpoint }
    }
    save({})
    if (checkpoint.stored?.dandisetId) progress.dandisetId = checkpoint.stored.dandisetId
    if (checkpoint.workspaceId !== undefined) progress.workspaceId = checkpoint.workspaceId
    const doneEarlier = (id: RunStepId) => progress.done(id, DONE_EARLIER)

    if (retryNonBlockingOf) return retryNonBlocking(retryNonBlockingOf)

    try {
      // Before anything moves: the protocol and the file.
      const { repo, userId } = checkBeforeStarting(input)
      // This run's folder in the workspace (the repository's zip unpacks into it as <repo>-<ref>/).
      if (!checkpoint.runFolderAt) save({ runFolderAt: new Date().toISOString() })
      const layout = workspaceLayout(protocol.id, new Date(checkpoint.runFolderAt!))
      if (!hasData) {
        progress.skip(RUN_STEP.upload)
        progress.skip(RUN_STEP.data)
      }
      const sharesCopy = hasData && input.shareWithMaabcd !== false && !!protocol.maabcdAggregateDandisetId
      if (!sharesCopy) progress.skip(RUN_STEP.maabcd)
      progress.emit('Starting…')

      // 1. Upload the file straight to the bucket. Nothing else starts until it has landed.
      let stored: StoredObject | null = null
      if (checkpoint.stored) {
        stored = checkpoint.stored
        doneEarlier(RUN_STEP.upload)
      } else if (file) {
        stored = await inStep(RUN_STEP.upload, () => uploadFile(file, userId))
        const inputFolder = await uploadFolderOf(file)
        save({ stored, ...(inputFolder ? { inputFolder } : {}) })
      }
      // The MAABCD copy: its own step, which never stops the run.
      if (sharesCopy) await shareWithMaabcd(stored)
      if (stopped()) return

      // 2. Get the workspace: the selected one, or a new one, recorded in the dandiset's metadata so
      // the next upload for this protocol finds both.
      const workspaceId = await inStep(RUN_STEP.workspace, async () => {
        const id = await prepareWorkspace()
        save({ workspaceId: id })
        if (!checkpoint.workspaceRecorded) {
          if (stored) await objectStore.recordWorkspace?.(stored, id, protocolRef())
          save({ workspaceRecorded: true })
        }
        return id
      })
      if (stopped()) return

      if (!(await importAndRun(workspaceId, stored, repo, layout))) return
      progress.finish('The analysis has finished')
    } catch (err) {
      progress.fail(err)
    }

    /** Steps 3–6, in this run's folder. True once the notebooks have all run and passed. */
    async function importAndRun(workspaceId: number, stored: StoredObject | null, repo: { folder: string },
      layout: ReturnType<typeof workspaceLayout>): Promise<boolean> {
      const repoDir = `${layout.run}/${repo.folder}`
      // 3. Import the analysis code (the protocol's repository).
      if (checkpoint.repoImported) doneEarlier(RUN_STEP.repo)
      else {
        await inStep(RUN_STEP.repo, () => importRepo(workspaceId, repo, layout.run))
        save({ repoImported: true })
      }

      // 4. Import the uploaded data.
      if (stored && checkpoint.dataImported) doneEarlier(RUN_STEP.data)
      else if (stored) {
        const upload = stored
        await inStep(RUN_STEP.data, () => importData(workspaceId, upload, layout.inputs))
        save({ dataImported: true })
      }

      // Already submitted (the page was reloaded while they ran): follow them, don't resubmit.
      if (checkpoint.submitted) {
        doneEarlier(RUN_STEP.imports)
        const submitted = checkpoint.submitted
        return inStep(RUN_STEP.run, () => watchRun(workspaceId, submitted, layout))
      }

      // 5. Wait for the imports, and find the notebooks to run. If this fails, the folder may hold
      // a failed or half-finished import: the next attempt starts a new folder.
      if (stopped()) return false
      const notebooks = await inStep(RUN_STEP.imports, () => waitForImports(workspaceId, layout.run, repoDir))
      if (!notebooks) return false

      // 6. Run the notebooks.
      return inStep(RUN_STEP.run, () => runNotebooks(workspaceId, repoDir, notebooks, layout, !!stored))
    }

    /** A finished run's Retry: its failed non-blocking steps (only the MAABCD copy) run again. */
    async function retryNonBlocking(steps: RunStep[]) {
      if (steps.some((s) => s.id === RUN_STEP.maabcd && s.state === 'failed')) await shareWithMaabcd(checkpoint.stored ?? null)
      progress.emit('Retried') // the step's own outcome is only reported with the next step's
    }

    // ── The steps ────────────────────────────────────────────────────────────────────────

    /** Before anything moves: a file the protocol can't read would only fail minutes later. */
    function checkBeforeStarting({ protocol, file }: RunProtocolInput): { repo: { folder: string }; userId: string } {
      const folder = parseRepoZipUrl(protocol.repoZipUrl)?.folder
      if (!protocol.repoZipUrl || !folder || !protocol.notebooksDir) {
        throw new UserFacingError(`The analysis for "${protocol.name}" isn't available yet.`)
      }
      const repo = { folder }
      const fileProblem = file && inputFileProblem(file, protocol.name, protocol.inputFormats)
      if (fileProblem) throw new UserFacingError(fileProblem)
      const userId = auth.tokenParsed?.sub
      if (typeof userId !== 'string') throw new UserFacingError('Not signed in; please sign in again')
      return { repo, userId }
    }

    /** Step 1. */
    async function uploadFile(file: File, userId: string): Promise<StoredObject> {
      const message = `Uploading ${file.name}…`
      progress.start(RUN_STEP.upload, 'uploading', message, `0 B of ${formatBytes(file.size)}`)
      let lastReport = 0
      const stored = await objectStore.put({
        file, protocolId: protocol.id, userSub: userId,
        resume: checkpoint.upload,
        onCheckpoint: (upload) => save({ upload }),
        // After the file itself, the BIDS files made from it go up one by one: shown, so it isn't taken for stuck.
        onBidsProgress: (written, total) => progress.update(RUN_STEP.upload, `Writing BIDS files: ${written} of ${total}`, message),
        dandisets: {
          user: input.dandisetId,
          newName: input.dandisetName?.trim() || protocol.name,
          protocol: { ...protocolRef(), description: protocol.description },
          maabcd: input.shareWithMaabcd === false ? undefined : protocol.maabcdAggregateDandisetId,
        },
        bids: bidsInput(),
      }, (sent, total) => {
        if (Date.now() - lastReport < RUN_SETTINGS.uploadProgressMs && sent < total) return
        lastReport = Date.now()
        const pct = total ? Math.round((sent / total) * 100) : 100
        progress.update(RUN_STEP.upload, `${formatBytes(sent)} of ${formatBytes(total)} (${pct}%)`, message)
      })
      // Kept by the dialog, so a retry uploads into the same dandiset rather than creating another.
      if (stored.dandisetId) progress.dandisetId = stored.dandisetId
      progress.done(RUN_STEP.upload, undefined, 'Upload finished')
      return stored
    }

    function protocolRef() {
      return { id: protocol.id, name: protocol.name, url: repoPage(protocol.repoZipUrl) }
    }

    /** How the upload is put into the researcher's dandiset as BIDS (the MAABCD copy is the zip only). */
    function bidsInput() {
      return {
        config: protocol.bids,
        protocol: { ...protocolRef(), description: protocol.description },
        ...(input.researcher ? { authors: [input.researcher] } : {}),
      }
    }

    /** The MAABCD copy's step; a failure is left for its Retry. */
    async function shareWithMaabcd(stored: StoredObject | null) {
      if (!stored || !objectStore.shareWithMaabcd) return progress.skip(RUN_STEP.maabcd)
      if (checkpoint.maabcdShared) return doneEarlier(RUN_STEP.maabcd)
      progress.start(RUN_STEP.maabcd, 'uploading', 'Sharing with the MAABCD consortium…')
      try {
        await objectStore.shareWithMaabcd(stored, protocol.maabcdAggregateDandisetId!, file)
        save({ maabcdShared: true })
        progress.done(RUN_STEP.maabcd)
      } catch (err) {
        // TODO: report to Sentry once the frontend has it.
        console.error('Not shared with the MAABCD consortium', err)
        progress.failStep(RUN_STEP.maabcd, userMessage(err, RUN_STEP.maabcd))
      }
    }

    /** Step 2. */
    async function prepareWorkspace(): Promise<number> {
      progress.start(RUN_STEP.workspace, 'workspace', 'Getting the workspace ready…')
      // A run picked up again (perhaps days later): its workspace may have been deleted since.
      if (checkpoint.workspaceId !== undefined) {
        if (!(await workspaceApi.getWorkspaceOwner(await token(), checkpoint.workspaceId))) {
          throw new UserFacingError('The workspace for this run no longer exists. Please start a new upload.')
        }
        progress.done(RUN_STEP.workspace, undefined, 'Workspace ready')
        return checkpoint.workspaceId
      }
      // The dandiset's recorded workspace, while it is still the researcher's; else a new one.
      if (input.workspaceId !== undefined
        && (await workspaceApi.getWorkspaceOwner(await token(), input.workspaceId)) === auth.tokenParsed?.sub) {
        progress.done(RUN_STEP.workspace, undefined, 'Workspace ready')
        return input.workspaceId
      }
      const id = await workspaceApi.createWorkspace(await token(), input.workspaceName, [`maabcd:${protocol.id}`])
      progress.workspaceId = id
      progress.done(RUN_STEP.workspace, undefined, 'Workspace ready')
      return id
    }

    /** Step 3. */
    async function importRepo(workspaceId: number, repo: { folder: string }, folder: string) {
      progress.start(RUN_STEP.repo, 'importing', 'Importing the analysis code…')
      await workspaceApi.importResource(await token(), {
        workspaceId, name: repo.folder, url: protocol.repoZipUrl!, folder, resourceType: 'g',
      })
      progress.done(RUN_STEP.repo)
    }

    /** Step 4. */
    async function importData(workspaceId: number, stored: StoredObject, folder: string) {
      progress.start(RUN_STEP.data, 'importing', 'Importing your data…')
      await workspaceApi.importResource(await token(), {
        workspaceId, name: stored.name, url: stored.url, folder, resourceType: 'e',
      })
      progress.done(RUN_STEP.data)
    }

    /**
     * Step 5. Returns the notebooks to run, relative to the repository, in byte order of their
     * names (as the contract says: zero-padded prefixes); null if the dialog was closed meanwhile.
     */
    async function waitForImports(workspaceId: number, runDir: string, repoDir: string): Promise<string[] | null> {
      progress.start(RUN_STEP.imports, 'importing', 'Waiting for the imports to finish…')
      let resources: WorkspaceResourceState[] = []
      // Only this run's imports count: a reused workspace can hold older resources that failed or
      // never finished, and those must not fail or stall every later run.
      const ours = (r: WorkspaceResourceState) => !!r.path?.startsWith(`${runDir}/`)
      const ended = await pollUntil(async () => {
        resources = await workspaceApi.getWorkspaceResources(await token(), workspaceId)
        const failed = resources.find((r) => ours(r) && r.status === 'e')
        if (failed) {
          // OSB couldn't import it: the next attempt imports into a new folder.
          save(NEW_RUN_FOLDER)
          throw new Error(`OSB could not import ${failed.name}`)
        }
        return !resources.some((r) => r.id === -1 || (ours(r) && r.status === 'p'))
      }, { everyMs: RUN_SETTINGS.importPollMs, timeoutMs: RUN_SETTINGS.importTimeoutMs, stopped })
      if (ended === 'timeout') {
        // Never finished: the next attempt imports into a new folder.
        save(NEW_RUN_FOLDER)
        throw new UserFacingError('Copying the files into the workspace is taking too long. Please try again later.',
          `The imports did not finish within ${RUN_SETTINGS.importTimeoutMs / 60_000} minutes`)
      }
      if (ended !== 'done') return null
      // The visible notebooks directly in the notebooks folder, relative to the repository.
      const folderInRepo = `${protocol.notebooksDir}/`
      const notebooks = resources
        .map((r) => (r.path?.startsWith(`${repoDir}/`) ? r.path.slice(repoDir.length + 1) : ''))
        .filter((path) => {
          const name = path.slice(folderInRepo.length)
          return path.startsWith(folderInRepo) && name.endsWith('.ipynb') && !name.includes('/') && !name.startsWith('.')
        })
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      if (!notebooks.length) {
        // Imported, but not usable: the next attempt imports into a new folder.
        save(NEW_RUN_FOLDER)
        throw new UserFacingError('The analysis code has no notebooks to run. Please let the protocol\'s maintainers know.',
          `No notebooks in ${repoDir}/${folderInRepo} after the import`)
      }
      progress.done(RUN_STEP.imports)
      return notebooks
    }

    /** Step 6. True once the notebooks have all run; false if it stopped watching first. */
    async function runNotebooks(workspaceId: number, repoDir: string, notebooks: string[],
      layout: ReturnType<typeof workspaceLayout>, hasData: boolean): Promise<boolean> {
      progress.start(RUN_STEP.run, 'running', 'Starting the notebooks…', 'Submitting')
      await workspaceApi.startRun(await token(), workspaceId, {
        // Removed once copied: every run gets the repository as it is now.
        repo: { dir: repoDir, discard: true },
        setup: {
          requirements: protocol.requirements ?? REPOSITORY_SETUP.requirements,
          pythonPath: protocol.pythonPath ?? REPOSITORY_SETUP.pythonPath,
          install: protocol.install ?? REPOSITORY_SETUP.install,
        },
        notebooks,
        // The notebooks' INPUT_DIR and OUTPUT_DIR parameters: they read the upload and write their
        // results in the run's folder. Without an upload they use their own example data. A zip whose
        // files are all in one folder: that folder, where OSB's unzip leaves them.
        inputDir: hasData ? [layout.inputs, checkpoint.inputFolder].filter(Boolean).join('/') : undefined,
        outputDir: layout.outputs,
        results: { notebooks: layout.notebooks, log: layout.log },
        ...(protocol.image ? { image: protocol.image } : {}),
      })
      // Submitted: the code is consumed (discard), so from here on a retry follows this run.
      save({ submitted: notebooks })
      return watchRun(workspaceId, notebooks, layout)
    }

    /** Follows submitted notebooks to their end. Once it has seen the end, a retry is a new run. */
    async function watchRun(workspaceId: number, notebooks: string[], layout: ReturnType<typeof workspaceLayout>): Promise<boolean> {
      progress.start(RUN_STEP.run, 'running', 'Running the notebooks…', 'Running the notebooks')
      progress.outputsDir = layout.run
      // Followed through `GET /workspace/{id}`, as the imports are: while a workflow for the
      // workspace runs, OSB lists a placeholder resource (id -1). Seen, then gone: the run is over.
      let seen = false
      const submitted = Date.now()
      const ended = await pollUntil(async () => {
        const running = (await workspaceApi.getWorkspaceResources(await token(), workspaceId)).some((r) => r.id === -1)
        if (running && !seen) progress.update(RUN_STEP.run, 'Running the notebooks', 'Running the notebooks…')
        seen ||= running
        // Never seen: a run that ends within seconds can finish between two polls.
        return seen ? !running : Date.now() - submitted > RUN_SETTINGS.runStartTimeoutMs
      }, { everyMs: RUN_SETTINGS.runPollMs, timeoutMs: RUN_SETTINGS.runTimeoutMs, stopped })
      if (ended === 'timeout') progress.stopWatching(RUN_STEP.run, 'Still running in the workspace; open it to follow the results')
      if (ended !== 'done') return false

      // Whether it succeeded. The run task leaves the executed notebooks in notebooks/ if every one
      // passed, else in notebooks.failed/ (the failed one last), and its workflow ends with a scan
      // either way, so one of the two is listed once the placeholder is gone (after a short lag:
      // the scan reports through an event queue).
      const executed = notebooks.map((nb) => `${layout.notebooks}/${nb.split('/').pop()}`)
      const failedDir = `${layout.failedNotebooks}/`
      let failedAt: string | undefined
      const listed = await pollUntil(async () => {
        const paths = (await workspaceApi.getWorkspaceResources(await token(), workspaceId)).flatMap((r) => r.path ?? [])
        failedAt = paths.filter((path) => path.startsWith(failedDir)).sort().pop()
        return !!failedAt || executed.every((path) => paths.includes(path))
      }, { everyMs: RUN_SETTINGS.runPollMs, timeoutMs: RUN_SETTINGS.runResultTimeoutMs, stopped })
      if (listed === 'stopped') return false
      save(NEW_RUN_FOLDER)
      // The user reads the run step's plain sentence; which notebook failed goes to the console.
      if (failedAt) throw new Error(`${failedAt} failed; see ${layout.log}`)
      // Neither: it stopped before any notebook ran (e.g. installing the requirements).
      if (listed === 'timeout') throw new Error(`The run ended with no executed notebooks in ${layout.notebooks}/ or ${failedDir}; see ${layout.log}`)
      progress.done(RUN_STEP.run, `Results in ${layout.run}/`)
      return true
    }
  }
}
