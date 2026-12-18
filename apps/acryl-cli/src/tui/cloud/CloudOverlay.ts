/**
 * `/cloud` overlay for T113: the terminal's Continue in the cloud flow. The command is registered once by `runAcrylTui` through
 * `ctx.get('tuiCommands')` (first-party, like `/market`) and opens this component closed over the active TuiSession.
 */
import type { Component, TUI } from '@earendil-works/pi-tui'
import type { TuiCommandRegistration } from '../tui-commands-service.ts'
import { Key, matchesKey } from '@earendil-works/pi-tui'
import type { AcrylSessionBridge } from '@acryldev/harness-runtime'
import { CloudMove, type CloudPersistence } from './CloudMove.ts'
import { emptyMiniTextField, miniTextFieldInput, renderMiniTextField, type MiniTextFieldState } from '../miniTextField.ts'
import { fgRole } from '../theme.ts'
import type { TuiStore } from '../store.ts'

const bold = (s: string): string => `\x1b[1m${s}\x1b[0m`
const secondary = fgRole('secondary')
const muted = fgRole('muted')
const errorColor = fgRole('error')
const success = fgRole('success')
const accent = fgRole('primary')

export interface CloudSession {
  readonly sessionId: string
  readonly bridge: AcrylSessionBridge
  readonly store: TuiStore
}

export interface CloudCommandOptions {
  readonly getSession: () => CloudSession | undefined
  readonly persistence: CloudPersistence | undefined
  readonly env: Readonly<Record<string, string | undefined>>
  readonly platform: NodeJS.Platform
  readonly fetch: typeof fetch
  readonly cwd: string
  readonly home: string
}

export interface CloudCommands {
  register(registration: TuiCommandRegistration): () => void
}

/** Registers `/cloud` on the TUI command surface; the returned disposer removes it. */
export function registerCloudCommand(commands: CloudCommands | undefined, options: CloudCommandOptions): () => void {
  if (commands === undefined) return () => {}
  return commands.register({
    command: '/cloud',
    description: 'Continue this session in the cloud: move it to a WebBoxes box and bring it back',
    open: ({ tui, close }) => new CloudOverlay(tui, close, options),
  })
}

export class CloudOverlay implements Component {
  private readonly move: CloudMove | undefined
  private readonly session: CloudSession | undefined
  private readonly tui: TUI
  private readonly close: () => void
  private boxField: MiniTextFieldState = emptyMiniTextField()
  private draftField: MiniTextFieldState = emptyMiniTextField()
  private draftInitialized = false
  private disposed = false

  constructor(tui: TUI, close: () => void, options: CloudCommandOptions) {
    this.tui = tui
    this.close = close
    this.session = options.getSession()
    if (this.session !== undefined) {
      this.move = new CloudMove({
        sessionId: this.session.sessionId,
        bridge: this.session.bridge,
        persistence: options.persistence,
        env: options.env,
        platform: options.platform,
        fetch: options.fetch,
        cwd: options.cwd,
        home: options.home,
        onChange: () => {
          const state = this.move?.state
          if (state?.kind === 'moved' && !this.draftInitialized) {
            this.draftInitialized = true
            this.draftField = emptyMiniTextField(state.continueText)
          }
          this.tui.requestRender()
        },
        onReattached: (events, snapshot) => {
          this.session?.store.reloadEvents(events)
          this.session?.store.setStatus(snapshot.agentStatus === 'running' ? 'running' : 'idle')
        },
      })
    }
  }

  invalidate(): void {}

  /** Stop the watch and drop a prepared temp folder when the overlay leaves the screen. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.move?.dispose()
  }

  private finish(): void {
    this.move?.dispose()
  }

  render(_width: number): string[] {
    if (this.session === undefined || this.move === undefined) {
      return [bold(secondary('Continue in the cloud')), errorColor('No active session to move.'), muted('esc close')]
    }
    const header = bold(secondary('Continue in the cloud'))
    const state = this.move.state
    switch (state.kind) {
      case 'start':
        return [
          header,
          muted('Move this session to a WebBoxes box and continue it there. It stops here first.'),
          state.error === undefined ? '' : errorColor(state.error),
          `${accent('Box id')} ${renderMiniTextField(this.boxField, true)}`,
          muted('enter start · esc close'),
        ].filter(line => line !== '')
      case 'folder':
        return [
          header,
          state.text,
          '',
          muted('enter move the conversation only · esc cancel'),
        ]
      case 'working':
        return [header, muted(state.line), muted('please wait')]
      case 'keys':
        return [
          header,
          ...state.text.split('\n').map(line => errorColor(line)),
          '',
          `${state.prompt}${accent('▏')}`,
          muted('y send without them · n cancel'),
        ]
      case 'moved': {
        const lines = [header, ...state.lines.map(line => success(line))]
        if (state.events.length > 0) lines.push('', bold(secondary('Following the run')), ...state.events)
        if (state.message !== undefined) lines.push('', errorColor(state.message))
        if (!state.sent) {
          lines.push('', `${accent('Message the box')} ${renderMiniTextField(this.draftField, true)}`)
        } else if (!state.watching && state.busy) {
          lines.push('', muted('bringing the session back...'))
        }
        const footer = state.busy
          ? 'please wait'
          : state.sent
            ? 'ctrl+b bring back'
            : 'enter send · ctrl+b bring back'
        lines.push('', muted(footer))
        return lines
      }
      case 'closed':
        return [
          header,
          ...state.lines.flatMap(line => line.split('\n')).map(line => (state.tone === 'error' ? errorColor(line) : success(line))),
          '',
          muted('esc close'),
        ]
    }
  }

  handleInput(data: string): void {
    if (this.session === undefined || this.move === undefined) {
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) this.close()
      return
    }
    const state = this.move.state
    if (state.kind === 'start') {
      if (matchesKey(data, Key.escape)) {
        this.finish()
        this.close()
        return
      }
      if (matchesKey(data, Key.enter)) {
        void this.move.moveToBox(this.boxField.value)
        return
      }
      const next = miniTextFieldInput(this.boxField, data)
      if (next !== undefined) {
        this.boxField = next
        this.tui.requestRender()
      }
      return
    }
    if (state.kind === 'folder') {
      if (matchesKey(data, Key.escape)) {
        this.finish()
        this.close()
        return
      }
      if (matchesKey(data, Key.enter)) void this.move.confirmBoxWithoutFolder()
      return
    }
    if (state.kind === 'working') return
    if (state.kind === 'keys') {
      if (data === 'y' || data === 'Y') {
        void this.move.confirmKeyRemoval(true)
        return
      }
      if (data === 'n' || data === 'N' || matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) {
        void this.move.confirmKeyRemoval(false)
      }
      return
    }
    if (state.kind === 'closed') {
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter) || data === 'q') {
        this.finish()
        this.close()
      }
      return
    }
    // moved
    if (state.busy) return
    if (matchesKey(data, Key.ctrl('b'))) {
      void this.move.bringBack()
      return
    }
    if (state.sent) return
    if (matchesKey(data, Key.enter)) {
      const content = this.draftField.value
      void this.move.sendMessage(content).then(() => {
        const after = this.move?.state
        if (after?.kind === 'moved' && after.sent) {
          this.draftField = emptyMiniTextField('')
          this.tui.requestRender()
        }
      })
      return
    }
    const next = miniTextFieldInput(this.draftField, data)
    if (next !== undefined) {
      this.draftField = next
      this.tui.requestRender()
    }
  }
}
