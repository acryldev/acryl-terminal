import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { tuiStoreFor } from '../../src/tui-app/session.js'

const durable = [
  { type: 'user/message', seq: 8, time: 0, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Remember LIGHTHOUSE' }] } },
  { type: 'assistant/message', seq: 17, time: 0, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'LIGHTHOUSE' }] } } },
] as unknown as SessionEvent[]

describe('the TUI store a session starts with', () => {
  it('seeds a resumed session with its durable log so the earlier turns are on screen', () => {
    const store = tuiStoreFor('acryl-session-1', durable)
    expect(store.getSnapshot().events).toEqual(durable)
    expect(store.getSnapshot().replayThrough).toBe(17)
  })

  it('starts a fresh session empty, whatever log it was handed', () => {
    expect(tuiStoreFor(undefined, durable).getSnapshot().events).toEqual([])
  })
})
