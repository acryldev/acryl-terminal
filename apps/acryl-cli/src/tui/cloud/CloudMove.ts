/**
 * T113: the live mid-task move (`/cloud`) inside the TUI process. The terminal's bridge owns the DSH Agent handle and its writer lock, so the
 * move runs here instead of in another `acryl cloud` process: close the bridge's session handle, then run the same `@acryldev/session-move`
 * library functions the CLI uses (prepare, key confirmation, newer-copy check, send session and project, watch, message, bring back) and
 * resume the local session on cancel, failure before send, or bring-back.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AcrylSessionBridge } from '@acryldev/harness-runtime'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  checkNewerCopy,
  DEFAULT_BACK_MODEL,
  DEFAULT_BOX_MODEL,
  KEY_REMOVAL_PROMPT,
  keyRemovalText,
  messageInBox,
  newerCopyMessage,
  prepareMoveToBox,
  readBase,
  readWebBoxesToken,
  redactToken,
  rememberMerged,
  sendSessionToBox,
  sendWorkspaceForMove,
  sessionMoveFolder,
  takeBackFromBox,
  threadProblem,
  watchBox,
  type BoxEvent,
  type KeyFinding,
  type PersistenceLike,
  type Prepared,
  type SendTarget,
} from '@acryldev/session-move'

export interface CloudPersistence extends PersistenceLike {
  stat?(id: never): Promise<{ readonly header: { readonly cwd?: string } } | undefined>
}

export type CloudMoveState =
  | { readonly kind: 'start'; readonly error?: string }
  | { readonly kind: 'folder'; readonly boxId: string; readonly text: string }
  | { readonly kind: 'working'; readonly line: string }
  | { readonly kind: 'keys'; readonly findings: readonly KeyFinding[]; readonly text: string; readonly prompt: string }
  | {
      readonly kind: 'moved'
      readonly boxId: string
      readonly lines: readonly string[]
      readonly events: readonly string[]
      readonly continueText: string
      readonly message?: string
      readonly busy: boolean
      readonly sent: boolean
      readonly watching: boolean
    }
  | { readonly kind: 'closed'; readonly tone: 'error' | 'done'; readonly lines: readonly string[] }

export interface CloudMoveDeps {
  readonly sessionId: string
  readonly bridge: Pick<AcrylSessionBridge, 'close' | 'open' | 'events' | 'snapshot'>
  readonly persistence: CloudPersistence | undefined
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: NodeJS.Platform
  readonly fetch: typeof fetch
  readonly cwd: string
  readonly home: string
  readonly onChange: () => void
  readonly onReattached: (events: readonly SessionEvent[], snapshot: { readonly agentStatus: string }) => void
}

const kb = (bytes: number | undefined): string =>
  bytes === undefined ? '-' : bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`

const one = (line: string): string => line.replace(/\s+/g, ' ')

/** One watch event as a line, the same shape `acryl cloud watch` prints. */
const shown = (event: BoxEvent): string => {
  const text = one(typeof event.data === 'string' ? event.data : JSON.stringify(event.data))
  return `${event.event}${event.id === undefined ? '' : ` #${event.id}`} ${text.length > 400 ? `${text.slice(0, 400)}... (${text.length - 400} more characters)` : text}`
}

const countReasons = (reasons: readonly string[]): string => {
  const counts = new Map<string, number>()
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1)
  return [...counts].map(([reason, n]) => `${n} x ${reason.length > 110 ? `${reason.slice(0, 107)}...` : reason}`).join('; ')
}

const splitModel = (text: string): { provider: string; model: string } => {
  const slash = text.indexOf('/')
  return slash < 0 ? { provider: text, model: text } : { provider: text.slice(0, slash), model: text.slice(slash + 1) }
}

/** Said before anything is sent when the session's project folder is not a git repository, so only the conversation moves. */
export const NO_GIT_FOLDER_TEXT = "Your project folder isn't a git repository, so its files stay here; only the conversation moves"

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

const isGitRepository = (path: string): Promise<boolean> =>
  new Promise((resolve) => {
    const child = spawn('git', ['rev-parse', '--is-inside-work-tree'], { cwd: path, stdio: 'ignore' })
    child.on('error', () => resolve(false))
    child.on('close', (code) => resolve(code === 0))
  })

export class CloudMove {
  private current: CloudMoveState = { kind: 'start' }
  private token = ''
  private base = ''
  private boxId: string | undefined
  private workDir: string | undefined
  private prepared: Extract<Prepared, { ok: true }> | undefined
  private closed = false
  private warnedNoFolder = false
  private watchAbort: AbortController | undefined
  private readonly folder: string
  private readonly deps: CloudMoveDeps

  constructor(deps: CloudMoveDeps) {
    this.deps = deps
    this.folder = sessionMoveFolder(deps.home, deps.sessionId)
  }

  get state(): CloudMoveState {
    return this.current
  }

  private redact(text: string): string {
    return redactToken(text, this.token)
  }

  private update(next: CloudMoveState): void {
    this.current = next
    this.deps.onChange()
  }

  private cleanupWork(): void {
    if (this.workDir === undefined) return
    try {
      rmSync(this.workDir, { recursive: true, force: true })
    } catch {
      // Best effort: a leftover temp folder must not block the local session from reopening.
    }
    this.workDir = undefined
  }

  private stopWatch(): void {
    this.watchAbort?.abort()
    this.watchAbort = undefined
  }

  /** Stop whatever this move holds: the watch stream and the temporary prepared folder. Never touches the box or the local session. */
  dispose(): void {
    this.stopWatch()
    this.cleanupWork()
  }

  private target(boxId: string): SendTarget {
    return {
      base: this.base,
      boxId,
      thread: this.deps.sessionId,
      headers: { authorization: `Bearer ${this.token}` },
      fetch: this.deps.fetch,
    }
  }

  private async sessionCwd(): Promise<string> {
    try {
      const stat = await this.deps.persistence?.stat?.(this.deps.sessionId as never)
      if (typeof stat?.header.cwd === 'string' && stat.header.cwd !== '') return stat.header.cwd
    } catch {
      // Fall through to the process folder.
    }
    return this.deps.cwd
  }

  /** Resume the local session after its bridge handle was closed, and give the reloaded log to the TUI store. */
  private async reattach(): Promise<boolean> {
    if (!this.closed) return true
    this.stopWatch()
    try {
      await this.deps.bridge.open(this.deps.sessionId)
      const events = [...this.deps.bridge.events(this.deps.sessionId)]
      const snapshot = await this.deps.bridge.snapshot(this.deps.sessionId)
      this.closed = false
      this.deps.onReattached(events, snapshot)
      return true
    } catch (error) {
      return false
    }
  }

  private async fail(message: string): Promise<void> {
    this.stopWatch()
    this.cleanupWork()
    const reattached = await this.reattach()
    const lines = [this.redact(message)]
    if (!reattached) lines.push('The local session could not be reopened here; start ACRYL again to continue it.')
    this.update({ kind: 'closed', tone: 'error', lines })
  }

  /** Close the local session's handle, then prepare it for the box. */
  async moveToBox(rawBoxId: string): Promise<void> {
    if (this.current.kind !== 'start') return
    const boxId = rawBoxId.trim()
    if (boxId === '') {
      this.update({ kind: 'start', error: 'A box id is needed.' })
      return
    }
    if (this.deps.persistence === undefined) {
      this.update({ kind: 'start', error: 'This profile has no session persistence, so the session cannot be moved.' })
      return
    }
    try {
      this.token = readWebBoxesToken({ env: this.deps.env, platform: this.deps.platform })
      this.base = readBase(this.deps.env)
    } catch (error) {
      this.update({ kind: 'start', error: this.redact(error instanceof Error ? error.message : String(error)) })
      return
    }
    const problem = threadProblem(this.deps.sessionId)
    if (problem !== undefined) {
      this.update({ kind: 'start', error: problem })
      return
    }
    this.boxId = boxId
    const cwd = await this.sessionCwd()
    if (isDirectory(cwd) && !(await isGitRepository(cwd))) {
      this.update({ kind: 'folder', boxId, text: NO_GIT_FOLDER_TEXT })
      return
    }
    await this.beginMove()
  }

  /** Continue a move after the person saw that a non-git project folder stays here. */
  async confirmBoxWithoutFolder(): Promise<void> {
    if (this.current.kind !== 'folder') return
    this.warnedNoFolder = true
    await this.beginMove()
  }

  private async beginMove(): Promise<void> {
    const persistence = this.deps.persistence
    if (persistence === undefined) return
    this.update({ kind: 'working', line: 'Stopping the local session...' })
    try {
      await this.deps.bridge.close(this.deps.sessionId)
      this.closed = true
    } catch (error) {
      await this.fail(`The session could not be stopped here: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    let work: string
    try {
      work = mkdtempSync(join(tmpdir(), 'acryl-cloud-'))
      this.workDir = work
    } catch (error) {
      await this.fail(`The move could not start: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    this.update({ kind: 'working', line: 'Preparing the session...' })
    let prepared: Prepared
    try {
      const boxModel = splitModel(DEFAULT_BOX_MODEL)
      prepared = await prepareMoveToBox(persistence, this.deps.sessionId, { workDir: join(work, 'session'), model: { provider: boxModel.provider, modelId: boxModel.model } })
    } catch (error) {
      await this.fail(`The session could not be prepared: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (!prepared.ok) {
      const message =
        prepared.reason === 'in-use' || prepared.reason === 'too-large'
          ? prepared.message
          : `This session cannot move yet: ${countReasons(prepared.refusals.map(refusal => refusal.reason))}`
      await this.fail(message)
      return
    }
    this.prepared = prepared
    if (prepared.findings.length > 0) {
      this.update({ kind: 'keys', findings: prepared.findings, text: keyRemovalText(prepared.findings), prompt: KEY_REMOVAL_PROMPT })
      return
    }
    await this.sendPrepared()
  }

  async confirmKeyRemoval(yes: boolean): Promise<void> {
    if (this.current.kind !== 'keys' || this.prepared === undefined) return
    if (!yes) {
      await this.fail('Nothing was sent.')
      return
    }
    await this.sendPrepared()
  }

  private async sendPrepared(): Promise<void> {
    const prepared = this.prepared
    const boxId = this.boxId
    const persistence = this.deps.persistence
    if (prepared === undefined || boxId === undefined || persistence === undefined) return
    const target = this.target(boxId)
    this.update({ kind: 'working', line: 'Sending the session to the box...' })
    const firstCheck = await checkNewerCopy(target, this.folder)
    if (!firstCheck.ok) {
      await this.fail(
        `Could not check whether the box has a newer copy of this session${firstCheck.status === undefined ? '' : ` (HTTP ${firstCheck.status})`}: ${firstCheck.message}. ` +
          `The server must report the thread's lease at GET /api/webboxes/${boxId}/sessions/${this.deps.sessionId} (owner, releasedSha256). Nothing was sent.`,
      )
      return
    }
    if (firstCheck.newerCopy) {
      await this.fail(newerCopyMessage(this.deps.sessionId, boxId))
      return
    }
    const sent = await sendSessionToBox(prepared, target, { keyRemovalConfirmed: prepared.findings.length > 0 })
    if (!sent.ok) {
      const message = sent.reason === 'box-refused' ? `The box refused it (${sent.status}): ${sent.message}` : 'message' in sent ? sent.message : 'Nothing was sent.'
      await this.fail(message)
      return
    }
    const lines: string[] = []
    const notRepeated = sent.answer.notRepeated + prepared.plan.synthesizedResults
    lines.push(
      `Moved session ${this.deps.sessionId} to box ${boxId}: ${kb(prepared.bytes)}, imported ${sent.answer.imported ? 'yes' : 'no'}, resumed ${sent.answer.resumed ? 'yes' : 'no'}, tool calls not repeated ${notRepeated}.`,
    )
    try {
      const workspace = await sendWorkspaceForMove(target, { thread: this.deps.sessionId, file: join(this.workDir ?? tmpdir(), 'workspace.bundle'), cwd: await this.sessionCwd() })
      if (workspace.kind === 'none') lines.push('No project folder was sent (the session has none that exists).')
      else if (workspace.kind === 'sent') lines.push(`Sent the project folder ${workspace.project}: commit ${workspace.commit.slice(0, 12)} on ${workspace.branch}.`)
      else if (!(this.warnedNoFolder && workspace.message.includes('not a git repository'))) lines.push(workspace.message)
    } catch (error) {
      lines.push(`The session moved, but the project folder could not be sent: ${error instanceof Error ? error.message : String(error)}`)
    }
    lines.push(`Open it: ${this.base}/dashboard/webboxes (box ${boxId})`)
    this.cleanupWork()
    this.update({
      kind: 'moved',
      boxId,
      lines,
      events: [],
      continueText: prepared.continueText ?? '',
      busy: false,
      sent: false,
      watching: false,
    })
  }

  private startWatch(): void {
    const boxId = this.boxId
    if (boxId === undefined || this.watchAbort !== undefined) return
    const abort = new AbortController()
    this.watchAbort = abort
    const target = this.target(boxId)
    const update = (patch: { readonly watching?: boolean; readonly message?: string }) => {
      const state = this.current
      if (state.kind !== 'moved') return
      this.update({ ...state, ...patch })
    }
    void watchBox(target, {
      signal: abort.signal,
      onEvent: (event) => {
        const line = this.redact(shown(event))
        const state = this.current
        if (state.kind === 'moved') this.update({ ...state, events: [...state.events, line].slice(-200) })
      },
    }).then((ended) => {
      if (this.watchAbort === abort) this.watchAbort = undefined
      if (ended.reason === 'refused') update({ message: this.redact(`The box refused the watch (${ended.status}): ${ended.message}`), watching: false })
      else update({ watching: false })
    }).catch((error: unknown) => {
      if (this.watchAbort === abort) this.watchAbort = undefined
      update({ message: this.redact(`The watch stopped: ${error instanceof Error ? error.message : String(error)}`), watching: false })
    })
  }

  async sendMessage(text: string): Promise<void> {
    const state = this.current
    const boxId = this.boxId
    if (state.kind !== 'moved' || state.busy || boxId === undefined) return
    const content = text.trim()
    if (content === '') {
      this.update({ ...state, message: 'Say what the box should do next.' })
      return
    }
    this.update({ ...state, busy: true, message: undefined })
    const sent = await messageInBox(this.target(boxId), { messageId: randomUUID(), content })
    const now = this.current
    if (now.kind !== 'moved') return
    if (!sent.ok) {
      const base = sent.status === undefined ? `No answer from the server: ${sent.message}` : `The box refused it (${sent.status}): ${sent.message}`
      const uncertain = sent.uncertain ? ' It may have arrived; sending the same text again could run it twice in that case.' : ''
      this.update({ ...now, busy: false, message: this.redact(base + uncertain) })
      return
    }
    if (sent.status === 'unanswered') {
      this.update({ ...now, busy: false, message: this.redact(`The box took the message but gave no answer to it${sent.reason === undefined ? '' : `: ${sent.reason}`}.`) })
      return
    }
    const done = sent.status === 'done'
    const line = done
      ? `The box already ran this message. Bring the session home: press ctrl+b.`
      : `The box has the message (${sent.status}). Press ctrl+b to bring it back.`
    this.update({ ...now, busy: false, message: this.redact(line), sent: true, watching: !done })
    if (!done) this.startWatch()
  }

  async bringBack(): Promise<void> {
    const state = this.current
    const boxId = this.boxId
    if (state.kind !== 'moved' || state.busy || boxId === undefined || this.deps.persistence === undefined) return
    const target = this.target(boxId)
    this.update({ ...state, busy: true, message: undefined })
    try {
      const check = await checkNewerCopy(target, this.folder)
      if (check.ok && check.newerCopy) {
        const now = this.current
        if (now.kind === 'moved') this.update({ ...now, busy: false, message: this.redact(newerCopyMessage(this.deps.sessionId, boxId)) })
        return
      }
      const saved = join(this.folder, new Date().toISOString().replace(/[:.]/g, '-'))
      const result = await takeBackFromBox(target, this.deps.persistence, this.deps.sessionId, {
        model: splitModel(DEFAULT_BACK_MODEL),
        workDir: saved,
      })
      if (result.ok) {
        rememberMerged(this.folder, result.sha256)
        this.stopWatch()
        this.cleanupWork()
        const reattached = await this.reattach()
        const lines = [
          `Took ${this.deps.sessionId} back: ${result.newTurns} new turn${result.newTurns === 1 ? '' : 's'} from the box added here (${result.appended} log lines).`,
          `The box's copy is saved at ${result.file}`,
        ]
        if (!reattached) lines.push('The local session could not be reopened here; start ACRYL again to continue it.')
        this.update({ kind: 'closed', tone: reattached ? 'done' : 'error', lines })
        return
      }
      const now = this.current
      if (now.kind !== 'moved') return
      let message: string
      if (result.reason === 'box-refused') {
        let late = false
        if (result.status === 409 && result.code === undefined) {
          const checkAgain = await checkNewerCopy(target, this.folder)
          late = checkAgain.ok && checkAgain.newerCopy
        }
        if (late) message = newerCopyMessage(this.deps.sessionId, boxId)
        else {
          message = `The box refused it (${result.status}): ${result.message}`
          if (result.code === 'turn_running') message += '\nFollow the turn, then bring it back again.'
        }
      } else message = result.message
      if ('file' in result) message += `\nThe box's copy is saved at ${result.file}`
      this.update({ ...now, busy: false, message: this.redact(message) })
    } catch (error) {
      const now = this.current
      if (now.kind === 'moved') this.update({ ...now, busy: false, message: this.redact(`Failed: ${error instanceof Error ? error.message : String(error)}`) })
    }
  }

  /** Cancel the move while the local session is stopped: discard the copy and resume the local session. */
  async cancel(): Promise<void> {
    if (this.current.kind !== 'keys') return
    await this.fail('Nothing was sent.')
  }
}
