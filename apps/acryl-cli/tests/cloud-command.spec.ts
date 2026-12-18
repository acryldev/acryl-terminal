import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { KEY_REMOVAL_PROMPT, keyRemovalText, type KeyFinding } from '@acryldev/session-move'
import { afterEach, describe, expect, it } from 'vitest'
import { CloudMove, NO_GIT_FOLDER_TEXT, type CloudPersistence, type CloudMoveState } from '../src/tui/cloud/CloudMove.ts'
import { registerCloudCommand } from '../src/tui/cloud/CloudOverlay.ts'
import { TuiCommandsService } from '../src/tui/tui-commands-service.ts'

const homes: string[] = []
const initialToken = process.env.WEBBOXES_TOKEN
afterEach(async () => {
  if (initialToken === undefined) delete process.env.WEBBOXES_TOKEN
  else process.env.WEBBOXES_TOKEN = initialToken
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })))
})

const event = (seq: number, type: string, data: Record<string, unknown>, surfaceOp = 'append') => ({ seq, type, time: seq + 1, data, surfaceOp })

const completedTurn = (text: string) => [
  event(0, 'turn/start', { turn: 1 }),
  event(1, 'user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }),
  event(2, 'step/start', { turn: 1, step: 1 }),
  event(3, 'assistant/message', { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model', provider: 'test', model: 'test' } }, stream: [] }),
  event(4, 'step/end', { turn: 1, step: 1 }),
  event(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
]

function fakePersistence(open: (access: string) => Promise<unknown>): CloudPersistence {
  return { open: async (_id: never, access: 'write') => open(access) } as unknown as CloudPersistence
}

const readable = (events: readonly unknown[]) => ({
  read: async () => ({ events }),
  close: async () => {},
  append: async () => {},
  flush: async () => {},
})

function fakeBridge() {
  const calls = { close: 0, open: [] as string[] }
  const reattached: Array<{ events: readonly unknown[]; status: string }> = []
  const bridge = {
    close: async () => { calls.close += 1 },
    open: async (id?: string) => { calls.open.push(id ?? ''); return id ?? 'session-1' },
    events: () => [{ seq: 0, type: 'turn/start', time: 0, data: {} }],
    snapshot: async () => ({ agentStatus: 'idle' }),
  }
  return { bridge, calls, reattached }
}

async function createMove(open: (access: string) => Promise<unknown>) {
  process.env.WEBBOXES_TOKEN = 'test-token'
  const home = await mkdtemp(join(tmpdir(), 'acryl-cloud-test-'))
  homes.push(home)
  execFileSync('git', ['init', '-q'], { cwd: home })
  const fake = fakeBridge()
  const changes: CloudMoveState[] = []
  const move = new CloudMove({
    sessionId: 'session-1',
    bridge: fake.bridge as never,
    persistence: fakePersistence(open),
    env: process.env,
    platform: process.platform,
    fetch: (async () => new Response('{}')) as typeof fetch,
    cwd: home,
    home,
    onChange: () => { changes.push(move.state) },
    onReattached: (events, snapshot) => { fake.reattached.push({ events, status: snapshot.agentStatus }) },
  })
  return { move, fake, changes, home }
}

describe('/cloud in the TUI (T113)', () => {
  it('registers /cloud through tuiCommands and its disposer removes it', () => {
    const commands = new TuiCommandsService(new Context())
    const options = { getSession: () => undefined, persistence: undefined, env: {}, platform: process.platform, fetch, cwd: '/tmp', home: '/tmp' }
    const dispose = registerCloudCommand(commands, options)
    expect(commands.resolve('/cloud')?.description).toContain('Continue this session in the cloud')
    const component = commands.resolve('/cloud')?.open({ tui: {} as never, close: () => {} })
    expect(component?.render(80).join('\n')).toContain('Continue in the cloud')
    dispose()
    expect(commands.resolve('/cloud')).toBeUndefined()
  })

  it('asks the session-move key-removal question before sending and reopens the local session on no', async () => {
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz012345'
    const { move, fake } = await createMove(async () => readable(completedTurn(`my key is ${secret}`)))
    await move.moveToBox('11111111-1111-4111-8111-111111111111')
    expect(fake.calls.close).toBe(1)
    expect(move.state.kind).toBe('keys')
    if (move.state.kind !== 'keys') return
    const findings: readonly KeyFinding[] = move.state.findings
    expect(findings).toHaveLength(1)
    expect(move.state.text).toBe(keyRemovalText(findings))
    expect(move.state.prompt).toBe(KEY_REMOVAL_PROMPT)

    await move.confirmKeyRemoval(false)
    expect(move.state).toMatchObject({ kind: 'closed', tone: 'error', lines: ['Nothing was sent.'] })
    expect(fake.calls.open).toEqual(['session-1'])
    expect(fake.reattached).toHaveLength(1)
  })

  it('re-attaches when prepare refuses the session (in use) and prints the session-move message', async () => {
    const { move, fake } = await createMove(async () => {
      throw Object.assign(new Error('already owned'), { name: 'SessionAlreadyOwnedError' })
    })
    await move.moveToBox('11111111-1111-4111-8111-111111111111')
    expect(move.state).toEqual({
      kind: 'closed',
      tone: 'error',
      lines: ['The session is open in a window or another process. Stop it there first, then move it.'],
    })
    expect(fake.calls.open).toEqual(['session-1'])
    expect(fake.reattached).toHaveLength(1)
  })

  it('re-attaches on a refused plan and names the refusal as the CLI does', async () => {
    const { move, fake } = await createMove(async () => readable([
      event(0, 'user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: 'outside any turn' }], source: { kind: 'user' } }),
    ]))
    await move.moveToBox('11111111-1111-4111-8111-111111111111')
    expect(move.state).toEqual({
      kind: 'closed',
      tone: 'error',
      lines: ['This session cannot move yet: 1 x a message from the person outside a turn'],
    })
    expect(fake.calls.open).toEqual(['session-1'])
  })

  it('says before sending that a project folder which is not a git repository stays here, and proceeds only after Enter', async () => {
    process.env.WEBBOXES_TOKEN = 'test-token'
    const home = await mkdtemp(join(tmpdir(), 'acryl-cloud-test-'))
    homes.push(home)
    const fake = fakeBridge()
    const move = new CloudMove({
      sessionId: 'session-1',
      bridge: fake.bridge as never,
      persistence: fakePersistence(async () => {
        throw Object.assign(new Error('already owned'), { name: 'SessionAlreadyOwnedError' })
      }),
      env: process.env,
      platform: process.platform,
      fetch: (async () => new Response('{}')) as typeof fetch,
      cwd: home,
      home,
      onChange: () => {},
      onReattached: () => {},
    })
    await move.moveToBox('11111111-1111-4111-8111-111111111111')
    expect(move.state).toEqual({
      kind: 'folder',
      boxId: '11111111-1111-4111-8111-111111111111',
      text: "Your project folder isn't a git repository, so its files stay here; only the conversation moves",
    })
    expect(NO_GIT_FOLDER_TEXT).toBe("Your project folder isn't a git repository, so its files stay here; only the conversation moves")
    expect(fake.calls.close).toBe(0)
    await move.confirmBoxWithoutFolder()
    expect(fake.calls.close).toBe(1)
    expect(move.state).toMatchObject({ kind: 'closed', tone: 'error' })
  })

  it('cancel re-opens the local session after it was closed', async () => {
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz012345'
    const { move, fake } = await createMove(async () => readable(completedTurn(`key ${secret}`)))
    await move.moveToBox('11111111-1111-4111-8111-111111111111')
    expect(move.state.kind).toBe('keys')
    await move.cancel()
    expect(fake.calls.open).toEqual(['session-1'])
    expect(move.state).toMatchObject({ kind: 'closed', tone: 'error', lines: ['Nothing was sent.'] })
  })
})
