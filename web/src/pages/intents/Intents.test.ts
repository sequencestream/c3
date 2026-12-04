// @vitest-environment happy-dom
/* eslint-disable vue/one-component-per-file */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const intentsVuePath = join(dirname(fileURLToPath(import.meta.url)), 'Intents.vue')
import { mount } from '@vue/test-utils'
import { defineComponent, nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  INTENT_LIST_WIDTH_DESKTOP,
  clampIntentListWidth,
  maxIntentListWidth,
} from '@/lib/intent-list-resize'
import type { Intent, SessionStatus } from '@ccc/shared/protocol'
import Intents from './Intents.vue'

function intent(overrides: Partial<Intent> & { id: string }): Intent {
  return {
    workspaceName: '/proj',
    title: 'Intent',
    shortEnTitle: null,
    content: 'Do work',
    priority: 'P1',
    impactLevel: null,
    module: '',
    status: 'todo',
    dependsOn: [],
    dependsOnTypes: {},
    lastWorkSessionId: null,
    automate: false,
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
    runStatus: 'idle',
    branchName: null,
    latestCommitHash: null,
    baseBranch: 'main',
    baseBranchFallback: false,
    prs: [],
    linkedDeliveries: [],
    specPath: null,
    // 与迁移回填同口径:已批准→approved;有 spec 路径但未批准→pending;其余→raw。
    specStatus: overrides.specApproved ? 'approved' : overrides.specPath ? 'pending' : 'raw',
    specMode: null,
    effectiveSpecMode: 'sdd',
    specApproved: false,
    specApproveUser: null,
    specSessionId: null,
    specReviewSessionId: null,
    specReviewVerdict: null,
    specReviewReason: null,
    specReviewAt: null,
    specReviewFingerprint: null,
    specReviewReworkRounds: 0,
    specReviewMachineApprovalBlocked: false,
    reviewSessionId: null,
    reviewStatus: null,
    reviewFixRounds: 0,
    fixSessionId: null,
    fixStatus: null,
    intentSessionId: null,
    responsibleSubject: null,
    sessionActive: false,
    reviewInFlight: false,
    fixInFlight: false,
    actionDescriptor: null,
    ...overrides,
    id: overrides.id,
  }
}

const MobileStackStub = defineComponent({
  name: 'MobileStack',
  template: '<div><slot name="list" /><slot name="right" /></div>',
})

const IntentDetailStub = defineComponent({
  name: 'IntentDetail',
  props: {
    intent: { type: Object, default: null },
    requestedSubTab: { type: String, default: null },
    intentSessionStatus: { type: String, default: null },
    specSessionStatus: { type: String, default: null },
    specSessionRunning: { type: Boolean, default: false },
  },
  template: '<div data-testid="intent-detail">{{ intent?.id ?? "" }}</div>',
})

const ChatColumnStub = defineComponent({
  name: 'ChatColumn',
  props: { sessionBound: { type: Boolean, default: true } },
  template: '<div data-testid="standalone-chat" :data-session-bound="String(sessionBound)" />',
})

function mountIntents(
  intents: Intent[],
  sessionStatus?: Record<string, SessionStatus>,
  options: { activeSession?: string | null } = {},
) {
  return mount(Intents, {
    props: {
      project: '/proj',
      intents,
      sessionStatus,
      automation: null,
      intentSpecContent: null,
      intentSpecLoading: false,
      intentLogsById: {},
      intentLogsLoading: false,
      activeSession: options.activeSession ?? null,
      activeTitle: '',
      hasActiveSession: (options.activeSession ?? null) != null,
      messages: [],
      actionablePermissionId: null,
      taskModel: { tasks: [] },
      running: false,
      teamActive: false,
      connection: 'open',
      activity: { phase: 'idle' },
      queue: [],
      availableCommands: [],
    },
    global: {
      stubs: {
        MobileStack: MobileStackStub,
        IntentDetail: IntentDetailStub,
        ChatColumn: ChatColumnStub,
      },
    },
  })
}

describe('Intents.vue — default selected intent', () => {
  it('shows the left list first rendered intent in the right detail, not server order first', async () => {
    const wrapper = mountIntents([
      intent({ id: 'done-p0', status: 'done', priority: 'P0', completedAt: 100 }),
      intent({ id: 'todo-p1', status: 'todo', priority: 'P1' }),
    ])

    await nextTick()

    expect(wrapper.find('[data-testid="intent-detail"]').text()).toBe('todo-p1')
  })

  it('continues tracking the rendered first intent until the user manually selects a row', async () => {
    const wrapper = mountIntents([
      intent({ id: 'todo-old', status: 'todo', priority: 'P1' }),
      intent({ id: 'done-p0', status: 'done', priority: 'P0', completedAt: 100 }),
    ])
    await nextTick()
    expect(wrapper.find('[data-testid="intent-detail"]').text()).toBe('todo-old')

    await wrapper.setProps({
      intents: [
        intent({ id: 'done-p0', status: 'done', priority: 'P0', completedAt: 100 }),
        intent({ id: 'todo-new', status: 'todo', priority: 'P1' }),
      ],
    })
    await nextTick()

    expect(wrapper.find('[data-testid="intent-detail"]').text()).toBe('todo-new')

    await wrapper.findAll('.req-item-main')[1].trigger('click')
    expect(wrapper.find('[data-testid="intent-detail"]').text()).toBe('done-p0')

    await wrapper.setProps({
      intents: [
        intent({ id: 'done-p0', status: 'done', priority: 'P0', completedAt: 100 }),
        intent({ id: 'todo-newer', status: 'todo', priority: 'P1' }),
      ],
    })
    await nextTick()

    expect(wrapper.find('[data-testid="intent-detail"]').text()).toBe('done-p0')
  })
})

describe('Intents.vue — external select request (jump from work session)', () => {
  it('selects the requested intent over the default first row and emits consumed', async () => {
    const wrapper = mountIntents([
      intent({ id: 'todo-a', status: 'todo', priority: 'P1' }),
      intent({ id: 'todo-b', status: 'todo', priority: 'P2' }),
    ])
    await nextTick()
    // Default selection is the first rendered row.
    expect(wrapper.find('[data-testid="intent-detail"]').text()).toBe('todo-a')

    await wrapper.setProps({ requestedIntentId: 'todo-b' })
    await nextTick()

    expect(wrapper.find('[data-testid="intent-detail"]').text()).toBe('todo-b')
    expect(wrapper.emitted('requested-intent-consumed')).toHaveLength(1)
  })

  it('applies the request once the target lands in a later-loaded list', async () => {
    const wrapper = mountIntents([])
    // Request arrives before the list loads — silently waits, no consume yet.
    await wrapper.setProps({ requestedIntentId: 'todo-late' })
    await nextTick()
    expect(wrapper.emitted('requested-intent-consumed')).toBeUndefined()

    await wrapper.setProps({
      intents: [
        intent({ id: 'todo-first', status: 'todo', priority: 'P1' }),
        intent({ id: 'todo-late', status: 'todo', priority: 'P2' }),
      ],
    })
    await nextTick()

    expect(wrapper.find('[data-testid="intent-detail"]').text()).toBe('todo-late')
    expect(wrapper.emitted('requested-intent-consumed')).toHaveLength(1)
  })

  it('opens the standalone chat (not a detail) when a standalone intent-session is requested', async () => {
    const wrapper = mountIntents([intent({ id: 'todo-a', status: 'todo', priority: 'P1' })])
    await nextTick()
    expect(wrapper.find('[data-testid="intent-detail"]').exists()).toBe(true)

    await wrapper.setProps({ requestedIntentSessionId: 'chat-99' })
    await nextTick()

    // Right column flips to the standalone chat bound to the active session.
    expect(wrapper.find('[data-testid="standalone-chat"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="intent-detail"]').exists()).toBe(false)
    expect(wrapper.emitted('requested-intent-session-consumed')).toHaveLength(1)
  })

  it('ignores a request whose target never appears, leaving the default selection', async () => {
    const wrapper = mountIntents([intent({ id: 'todo-a', status: 'todo', priority: 'P1' })])
    await nextTick()

    await wrapper.setProps({ requestedIntentId: 'missing' })
    await nextTick()

    expect(wrapper.find('[data-testid="intent-detail"]').text()).toBe('todo-a')
    expect(wrapper.emitted('requested-intent-consumed')).toBeUndefined()
  })
})

describe('Intents.vue — dependency selection', () => {
  it('selects the dependency so its detail and left-list highlight update', async () => {
    const wrapper = mountIntents([
      intent({ id: 'current', status: 'todo', priority: 'P1' }),
      intent({ id: 'dependency', status: 'todo', priority: 'P2' }),
    ])
    await nextTick()

    wrapper.findComponent(IntentDetailStub).vm.$emit('select-dependency', 'dependency')
    await nextTick()

    expect(wrapper.find('[data-testid="intent-detail"]').text()).toBe('dependency')
    expect(wrapper.find('[data-intent-id="dependency"]').classes()).toContain('selected')
  })
})

describe('Intents.vue — spec-mode passthrough', () => {
  it.each([['fast'], [null]] as const)(
    're-emits the detail set-spec-mode (%s) upwards',
    async (mode) => {
      const wrapper = mountIntents([intent({ id: 'current', status: 'todo', priority: 'P1' })])
      await nextTick()

      wrapper.findComponent(IntentDetailStub).vm.$emit('set-spec-mode', 'current', mode)
      await nextTick()

      expect(wrapper.emitted('set-spec-mode')).toEqual([['current', mode]])
    },
  )
})

describe('Intents.vue — right column', () => {
  it('uses the title-bar plus button to add an intent without entering standalone chat', async () => {
    const wrapper = mountIntents([intent({ id: 'todo-1', status: 'todo', priority: 'P1' })])
    await wrapper.find('[data-testid="intent-list-create-intent"]').trigger('click')
    expect(wrapper.emitted('new-intent')).toHaveLength(1)
    expect(wrapper.emitted('new-intent-session')).toBeUndefined()
    expect(wrapper.find('[data-testid="intent-detail"]').exists()).toBe(true)
  })

  it('holds the requested session tab until the newly created intent snapshot arrives', async () => {
    const wrapper = mountIntents([intent({ id: 'old', status: 'todo', priority: 'P1' })])
    await wrapper.setProps({ requestedIntentId: 'created', requestedIntentSubTab: 'intentSession' })
    expect(wrapper.findComponent(IntentDetailStub).props('requestedSubTab')).toBeNull()
    await wrapper.setProps({
      intents: [intent({ id: 'old' }), intent({ id: 'created', status: 'draft' })],
    })
    await nextTick()
    expect(wrapper.find('[data-testid="intent-detail"]').text()).toBe('created')
    expect(wrapper.findComponent(IntentDetailStub).props('requestedSubTab')).toBe('intentSession')
  })
  it('shows the intent detail for the selected intent by default', async () => {
    const wrapper = mountIntents([intent({ id: 'todo-1', status: 'todo', priority: 'P1' })])
    await nextTick()

    expect(wrapper.find('[data-testid="intent-detail"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="standalone-chat"]').exists()).toBe(false)
    // The old segmented control stays gone — the left column is the intent list only.
    expect(wrapper.find('[data-testid="tab-sessions"]').exists()).toBe(false)
  })

  it('selecting an intent row exits a standalone chat opened by an external request', async () => {
    const wrapper = mountIntents([intent({ id: 'todo-1', status: 'todo', priority: 'P1' })])
    await nextTick()
    await wrapper.setProps({ requestedIntentSessionId: 'standalone-session' })
    expect(wrapper.find('[data-testid="standalone-chat"]').exists()).toBe(true)

    await wrapper.find('[data-intent-id="todo-1"] .req-item-main').trigger('click')

    expect(wrapper.find('[data-testid="intent-detail"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="standalone-chat"]').exists()).toBe(false)
  })
})

describe('Intents.vue — 独立聊天列会话绑定门控(流 B 跳转窗口)', () => {
  it('请求到达但活动会话未对齐目标时,sessionBound=false(不渲染旧会话状态)', async () => {
    const wrapper = mountIntents(
      [intent({ id: 'todo-a', status: 'todo', priority: 'P1' })],
      undefined,
      { activeSession: 'old-session' },
    )
    await nextTick()
    await wrapper.setProps({ requestedIntentSessionId: 'chat-99' })
    await nextTick()

    const chat = wrapper.find('[data-testid="standalone-chat"]')
    expect(chat.exists()).toBe(true)
    expect(chat.attributes('data-session-bound')).toBe('false')
    expect(wrapper.emitted('requested-intent-session-consumed')).toHaveLength(1)
  })

  it('活动会话对齐目标会话后 sessionBound=true(该会话自身状态正常渲染)', async () => {
    const wrapper = mountIntents(
      [intent({ id: 'todo-a', status: 'todo', priority: 'P1' })],
      undefined,
      { activeSession: 'old-session' },
    )
    await nextTick()
    await wrapper.setProps({ requestedIntentSessionId: 'chat-99' })
    await nextTick()
    expect(wrapper.find('[data-testid="standalone-chat"]').attributes('data-session-bound')).toBe(
      'false',
    )

    await wrapper.setProps({ activeSession: 'chat-99' })
    await nextTick()
    expect(wrapper.find('[data-testid="standalone-chat"]').attributes('data-session-bound')).toBe(
      'true',
    )
  })

  it('点意图行退出独立聊天列后复位捕获并回到详情', async () => {
    const wrapper = mountIntents(
      [intent({ id: 'todo-a', status: 'todo', priority: 'P1' })],
      undefined,
      { activeSession: 'chat-99' },
    )
    await nextTick()
    await wrapper.setProps({ requestedIntentSessionId: 'chat-99' })
    await nextTick()
    expect(wrapper.find('[data-testid="standalone-chat"]').attributes('data-session-bound')).toBe(
      'true',
    )

    await wrapper.find('[data-intent-id="todo-a"] .req-item-main').trigger('click')
    expect(wrapper.find('[data-testid="standalone-chat"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="intent-detail"]').exists()).toBe(true)
  })
})

describe('Intents.vue — 意图会话状态透传', () => {
  it('maps each selected intent to its own intentSessionId status', async () => {
    const wrapper = mountIntents(
      [
        intent({ id: 'todo-a', status: 'todo', priority: 'P1', intentSessionId: 's-a' }),
        intent({ id: 'todo-b', status: 'todo', priority: 'P2', intentSessionId: 's-b' }),
      ],
      { 's-a': 'running', 's-b': 'idle' },
    )
    await nextTick()

    const detail = wrapper.findComponent(IntentDetailStub)
    expect(detail.props('intentSessionStatus')).toBe('running')

    await wrapper.findAll('.req-item-main')[1].trigger('click')
    expect(detail.props('intentSessionStatus')).toBe('idle')
  })

  it('passes null when the intent has no session id or no status snapshot', async () => {
    const wrapper = mountIntents(
      [
        intent({ id: 'no-session', status: 'todo', priority: 'P1', intentSessionId: null }),
        intent({ id: 'unknown', status: 'todo', priority: 'P2', intentSessionId: 's-missing' }),
      ],
      { 's-other': 'running' },
    )
    await nextTick()

    const detail = wrapper.findComponent(IntentDetailStub)
    expect(detail.props('intentSessionStatus')).toBeNull()

    await wrapper.findAll('.req-item-main')[1].trigger('click')
    expect(detail.props('intentSessionStatus')).toBeNull()
  })
})

describe('Intents.vue — spec 会话状态透传', () => {
  it('maps each selected intent to its own specSessionId status', async () => {
    const wrapper = mountIntents(
      [
        intent({ id: 'todo-a', status: 'todo', priority: 'P1', specSessionId: 'sp-a' }),
        intent({ id: 'todo-b', status: 'todo', priority: 'P2', specSessionId: 'sp-b' }),
      ],
      { 'sp-a': 'running', 'sp-b': 'idle' },
    )
    await nextTick()

    const detail = wrapper.findComponent(IntentDetailStub)
    expect(detail.props('specSessionStatus')).toBe('running')

    await wrapper.findAll('.req-item-main')[1].trigger('click')
    expect(detail.props('specSessionStatus')).toBe('idle')
  })

  it('passes null when the intent has no spec session id or no status snapshot', async () => {
    const wrapper = mountIntents(
      [
        intent({ id: 'no-session', status: 'todo', priority: 'P1', specSessionId: null }),
        intent({ id: 'unknown', status: 'todo', priority: 'P2', specSessionId: 'sp-missing' }),
      ],
      { 'sp-other': 'running' },
    )
    await nextTick()

    const detail = wrapper.findComponent(IntentDetailStub)
    expect(detail.props('specSessionStatus')).toBeNull()

    await wrapper.findAll('.req-item-main')[1].trigger('click')
    expect(detail.props('specSessionStatus')).toBeNull()
  })

  it('leaves the specSessionRunning edit gate on active statuses only, independent of the dot', async () => {
    const wrapper = mountIntents(
      [
        intent({ id: 'a', status: 'todo', priority: 'P1', specSessionId: 'sp-a' }),
        intent({ id: 'b', status: 'todo', priority: 'P2', specSessionId: 'sp-b' }),
      ],
      // reconnecting 显示状态点但不属于门禁的活跃态;running 两者都成立。
      { 'sp-a': 'reconnecting', 'sp-b': 'running' },
    )
    await nextTick()

    const detail = wrapper.findComponent(IntentDetailStub)
    expect(detail.props('specSessionStatus')).toBe('reconnecting')
    expect(detail.props('specSessionRunning')).toBe(false)

    await wrapper.findAll('.req-item-main')[1].trigger('click')
    expect(detail.props('specSessionStatus')).toBe('running')
    expect(detail.props('specSessionRunning')).toBe(true)
  })
})

type Listener = (event: MediaQueryListEvent) => void

class MatchMediaController {
  private width = 1280
  private readonly lists = new Set<{
    media: string
    compute: () => boolean
    refresh: () => void
  }>()

  install(): void {
    vi.stubGlobal('matchMedia', (query: string): MediaQueryList => {
      const compute = (): boolean => {
        const maxWidth = /max-width:\s*(\d+)px/.exec(query)?.[1]
        const minWidth = /min-width:\s*(\d+)px/.exec(query)?.[1]
        if (maxWidth !== undefined && this.width > Number(maxWidth)) return false
        if (minWidth !== undefined && this.width < Number(minWidth)) return false
        return true
      }
      let last = compute()
      const listeners = new Set<Listener>()
      const list = {
        media: query,
        get matches() {
          return compute()
        },
        onchange: null as ((this: MediaQueryList, event: MediaQueryListEvent) => void) | null,
        addEventListener(type: string, listener: Listener): void {
          if (type === 'change') listeners.add(listener)
        },
        removeEventListener(type: string, listener: Listener): void {
          if (type === 'change') listeners.delete(listener)
        },
        dispatchEvent(): boolean {
          return true
        },
        refresh: (): void => {
          const next = compute()
          if (next === last) return
          last = next
          const event = { matches: next, media: query } as MediaQueryListEvent
          for (const listener of listeners) listener(event)
        },
      }
      this.lists.add({ media: query, compute, refresh: list.refresh })
      return list as unknown as MediaQueryList
    })
  }

  setWidth(width: number): void {
    this.width = width
    for (const entry of this.lists) entry.refresh()
  }
}

function mountIntentsDesktop(
  intents: Intent[],
  sessionStatus?: Record<string, SessionStatus>,
  attachTo?: HTMLElement,
) {
  return mount(Intents, {
    attachTo: attachTo ?? document.body,
    props: {
      project: '/proj',
      intents,
      sessionStatus,
      automation: null,
      intentSpecContent: null,
      intentSpecLoading: false,
      intentLogsById: {},
      intentLogsLoading: false,
      activeSession: null,
      activeTitle: '',
      hasActiveSession: false,
      messages: [],
      actionablePermissionId: null,
      taskModel: { tasks: [] },
      running: false,
      teamActive: false,
      connection: 'open',
      activity: { phase: 'idle' },
      queue: [],
      availableCommands: [],
    },
    global: {
      stubs: {
        IntentDetail: IntentDetailStub,
        ChatColumn: ChatColumnStub,
      },
    },
  })
}

describe('Intents.vue — desktop list resize', () => {
  let controller: MatchMediaController
  let host: HTMLDivElement

  beforeEach(() => {
    controller = new MatchMediaController()
    controller.install()
    controller.setWidth(1600)
    host = document.createElement('div')
    host.style.width = '2400px'
    host.style.display = 'flex'
    document.body.append(host)
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(2400)
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({ width: 2400 } as DOMRect)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    host.remove()
    try {
      localStorage.removeItem('c3.intentMergedListCollapsed')
    } catch {
      // happy-dom without --localstorage-file
    }
  })

  it('defaults list host to W and clamps drag between W and 2W', async () => {
    const wrapper = mountIntentsDesktop(
      [intent({ id: 'a', status: 'todo', priority: 'P1' })],
      {},
      host,
    )
    await nextTick()

    const listHost = wrapper.get('[data-testid="intents-list-host"]')
    expect(listHost.attributes('style')).toContain(`${INTENT_LIST_WIDTH_DESKTOP}px`)

    await nextTick()

    const splitter = wrapper.get('[data-testid="intents-col-splitter"]')
    const move = async (clientX: number): Promise<void> => {
      window.dispatchEvent(new PointerEvent('pointermove', { clientX, pointerId: 1 }))
      await nextTick()
    }
    await splitter.trigger('pointerdown', { clientX: 400, pointerId: 1, button: 0 })
    await move(-5000)
    expect(splitter.attributes('aria-valuenow')).toBe(String(INTENT_LIST_WIDTH_DESKTOP))
    await move(5000)
    expect(splitter.attributes('aria-valuenow')).toBe(String(INTENT_LIST_WIDTH_DESKTOP * 2))
    const mid = 1100
    await move(400 + (mid - INTENT_LIST_WIDTH_DESKTOP))
    expect(splitter.attributes('aria-valuenow')).toBe(String(mid))
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }))
    await nextTick()
    expect(listHost.attributes('style')).toContain(`${mid}px`)
    wrapper.unmount()
  })

  it('hides splitter when collapsed and resets session width after remount', async () => {
    const wrapperCollapsed = mountIntentsDesktop(
      [intent({ id: 'a', status: 'todo', priority: 'P1' })],
      undefined,
      host,
    )
    await nextTick()
    await wrapperCollapsed.find('.req-collapse-btn').trigger('click')
    await nextTick()
    expect(wrapperCollapsed.find('[data-testid="intents-col-splitter"]').exists()).toBe(false)
    wrapperCollapsed.unmount()
    try {
      localStorage.removeItem('c3.intentMergedListCollapsed')
    } catch {
      // happy-dom without --localstorage-file
    }

    const mounted = mountIntentsDesktop(
      [intent({ id: 'a', status: 'todo', priority: 'P1' })],
      undefined,
      host,
    )
    await nextTick()
    const listHost = mounted.get('[data-testid="intents-list-host"]')
    const splitter = mounted.get('[data-testid="intents-col-splitter"]')
    await splitter.trigger('pointerdown', { clientX: 500, pointerId: 1, button: 0 })
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 740, pointerId: 1 }))
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }))
    await nextTick()
    expect(listHost.attributes('style')).toContain('1200px')
    mounted.unmount()

    const fresh = mountIntentsDesktop(
      [intent({ id: 'a', status: 'todo', priority: 'P1' })],
      undefined,
      host,
    )
    await nextTick()
    expect(fresh.get('[data-testid="intents-list-host"]').attributes('style')).toContain(
      `${INTENT_LIST_WIDTH_DESKTOP}px`,
    )
    fresh.unmount()
  })

  it('stops below 2W when the container cannot fit detail min width', async () => {
    const containerWidth = INTENT_LIST_WIDTH_DESKTOP * 2 + 6 + 350
    const expectedMax = maxIntentListWidth({
      defaultW: INTENT_LIST_WIDTH_DESKTOP,
      containerWidth,
    })
    expect(expectedMax).toBeLessThan(INTENT_LIST_WIDTH_DESKTOP * 2)

    host.style.width = `${containerWidth}px`
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(containerWidth)

    const wrapper = mountIntentsDesktop(
      [intent({ id: 'a', status: 'todo', priority: 'P1' })],
      undefined,
      host,
    )
    await nextTick()
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({ width: containerWidth } as DOMRect)
    await nextTick()
    const splitter = wrapper.get('[data-testid="intents-col-splitter"]')
    await splitter.trigger('pointerdown', { clientX: 300, pointerId: 1, button: 0 })
    window.dispatchEvent(new PointerEvent('pointermove', { clientX: 5000, pointerId: 1 }))
    await nextTick()
    expect(splitter.attributes('aria-valuenow')).toBe(
      String(
        clampIntentListWidth(INTENT_LIST_WIDTH_DESKTOP * 2, {
          defaultW: INTENT_LIST_WIDTH_DESKTOP,
          containerWidth,
        }),
      ),
    )
    wrapper.unmount()
  })

  it('keeps aria-valuemax at least aria-valuemin when layout max is below W', async () => {
    const containerWidth = INTENT_LIST_WIDTH_DESKTOP + 200
    host.style.width = `${containerWidth}px`
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(containerWidth)
    vi.spyOn(host, 'getBoundingClientRect').mockReturnValue({ width: containerWidth } as DOMRect)

    const wrapper = mountIntentsDesktop(
      [intent({ id: 'a', status: 'todo', priority: 'P1' })],
      undefined,
      host,
    )
    await nextTick()
    const splitter = wrapper.get('[data-testid="intents-col-splitter"]')
    expect(splitter.attributes('aria-valuemin')).toBe(String(INTENT_LIST_WIDTH_DESKTOP))
    expect(splitter.attributes('aria-valuemax')).toBe(String(INTENT_LIST_WIDTH_DESKTOP))
    wrapper.unmount()
  })

  it('clears in-flight drag on window blur so arrow keys adjust width again', async () => {
    const wrapper = mountIntentsDesktop(
      [intent({ id: 'a', status: 'todo', priority: 'P1' })],
      undefined,
      host,
    )
    await nextTick()
    const listHost = wrapper.get('[data-testid="intents-list-host"]')
    const splitter = wrapper.get('[data-testid="intents-col-splitter"]')
    const before = listHost.attributes('style')
    await splitter.trigger('pointerdown', { clientX: 400, pointerId: 1, button: 0 })
    const mid = 1200
    window.dispatchEvent(
      new PointerEvent('pointermove', {
        clientX: 400 + (mid - INTENT_LIST_WIDTH_DESKTOP),
        pointerId: 1,
      }),
    )
    await nextTick()
    expect(listHost.attributes('style')).toContain(`${mid}px`)
    window.dispatchEvent(new Event('blur'))
    await nextTick()
    expect(listHost.attributes('style')).toBe(before)
    await splitter.trigger('keydown', { key: 'ArrowRight' })
    await nextTick()
    expect(splitter.attributes('aria-valuenow')).toBe(String(INTENT_LIST_WIDTH_DESKTOP + 16))
    wrapper.unmount()
  })
})

describe('Intents.vue — mobile list host', () => {
  let controller: MatchMediaController

  beforeEach(() => {
    controller = new MatchMediaController()
    controller.install()
    controller.setWidth(390)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('does not set desktop inline width on the list host', async () => {
    const wrapper = mountIntents([intent({ id: 'a', status: 'todo', priority: 'P1' })])
    await nextTick()
    const listHost = wrapper.get('[data-testid="intents-list-host"]')
    expect(listHost.attributes('style')).toBeUndefined()
    expect(listHost.classes()).not.toContain('intents-list-host--resized')
    wrapper.unmount()
  })

  it('keeps mobile inner .req-list flex-filled so .req-items can scroll (CSS contract)', () => {
    // happy-dom cannot reproduce clientHeight/scrollHeight; guard the mobile fill rule in SFC styles.
    const src = readFileSync(intentsVuePath, 'utf8')
    const mobileBlock = src.match(
      /@media \(max-width: 767px\) \{[\s\S]*\.intents-list-host :deep\(\.req-list\)[\s\S]*?\n\}/,
    )
    expect(mobileBlock).not.toBeNull()
    expect(mobileBlock![0]).toMatch(/\.intents-list-host :deep\(\.req-list\)/)
    expect(mobileBlock![0]).toMatch(/flex:\s*1/)
    expect(mobileBlock![0]).toMatch(/min-height:\s*0/)
  })
})
