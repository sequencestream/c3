<script setup lang="ts">
/*
 * Queue.vue — 自动化队列页(意图页内的独立视图)。
 *
 * 逐条回答「这条意图现在为什么不动」:阻塞原因、下次唤醒时间、最近一次内核决策,
 * 以及失败/退避/park 摘要。纯展示 + 上抛意图,不持有任何队列状态——数据来自服务端
 * 每轮对账后推送的 queue_detail 投影,人工动作也原样发回服务端由内核校验。
 *
 * 每个按钮对应且仅对应一个内核动作(宪法第 3 条:机器能做的人必须也能做):
 *   暂停/恢复 → 队列级控制;强制跳过/取消跳过、解除 park、覆盖结论(继续/停止)→ 单意图。
 * 客户端不预测结果:被服务端拒绝的动作走统一错误弹框,不会看起来像成功。
 */
import { computed, defineAsyncComponent, onUnmounted, ref, watch } from 'vue'
import { useTypedI18n } from '@/i18n'
import type {
  QueueControlAction,
  QueueDetail,
  QueueIntentDetail,
  TranscriptItem,
} from '@ccc/shared/protocol'

import ConfirmDialog from '@/components/ConfirmDialog/ConfirmDialog.vue'
import { transcriptToChat } from '@/lib/execution-view'
const ChatMessages = defineAsyncComponent(
  () => import('@/components/ChatMessages/ChatMessages.vue'),
)

const { t } = useTypedI18n()

const props = defineProps<{
  detail: QueueDetail | null
  transcript?: TranscriptItem[]
}>()

const emit = defineEmits<{
  (e: 'control', action: QueueControlAction, intentId?: string): void
  (e: 'refresh' | 'start' | 'stop' | 'load-session'): void
  (e: 'close'): void
  (e: 'select-intent', intentId: string): void
}>()

const items = computed<QueueIntentDetail[]>(() => props.detail?.items ?? [])
const paused = computed(() => props.detail?.state === 'paused')
const isEmpty = computed(() => items.value.length === 0)
const schedule = computed(() => props.detail?.scheduler)
const latest = computed(() => schedule.value?.rounds[0])
const completed = computed(() => schedule.value?.rounds.find((r) => r.finishedAt !== null))
const canCheck = computed(
  () =>
    !paused.value && !!schedule.value && ['sleeping', 'recovering'].includes(schedule.value.phase),
)
const tabs = ['items', 'history', 'session'] as const
const tab = ref<(typeof tabs)[number]>('items')
const confirm = ref<'stop' | 'rebuild' | null>(null)
const messages = computed(() => transcriptToChat(props.transcript))
const schedulerAt = computed(() => props.detail?.nextSchedulerRoundAt ?? null)
const schedulerRemaining = computed(() =>
  schedulerAt.value && schedulerAt.value > now.value
    ? remainingLabel(schedulerAt.value - now.value)
    : '',
)
watch(
  [tab, () => props.detail?.schedulingSessionId, () => completed.value?.roundNo],
  ([selected, id]) => {
    if (selected === 'session' && id) emit('load-session')
  },
)
watch(
  () => schedule.value?.id,
  () => {
    confirm.value = null
    tab.value = 'items'
  },
)
function refresh() {
  emit('refresh')
  if (tab.value === 'session' && props.detail?.schedulingSessionId) emit('load-session')
}
function confirmAction() {
  if (confirm.value === 'stop') emit('stop')
  else if (confirm.value === 'rebuild') emit('control', 'rebuild_scheduler')
  confirm.value = null
}

/** Localized label for a structured reason code, falling back to the raw code. */
function reasonLabel(code: string): string {
  if (!code) return t('queue.reason.none')
  const key = `queue.reason.${code}` as Parameters<typeof t>[0]
  const label = t(key)
  return label === key ? code : label
}

function actionLabel(action: string): string {
  if (!action) return '—'
  const key = `queue.action.${action}` as Parameters<typeof t>[0]
  const label = t(key)
  return label === key ? action : label
}

/** Absolute wall-clock for a wake-up; em dash when it is just the next tick. */
function whenLabel(at: number | null): string {
  if (at === null) return t('queue.nextWakeup.nextTick')
  return new Date(at).toLocaleTimeString()
}

function timeLabel(at: number | null): string {
  return at === null ? '—' : new Date(at).toLocaleString()
}

/*
 * 退避/冷却倒计时。这两类阻塞的解除条件只有「时间到」,等待期间界面若一动不动会被读成
 * 卡死。服务端投影里的 nextWakeupAt 是唯一权威截止时间,这里只做两件事:按秒展示剩余,
 * 以及到点催一次队列详情刷新——到点之后是继续跑还是换个原因挡住,仍由下一轮对账给出,
 * 客户端不预测、不改写阻塞结论。
 */
const COUNTDOWN_REASONS = new Set(['blocked_backoff', 'blocked_cooldown'])
const TICK_MS = 1000

const now = ref(Date.now())
let ticker: ReturnType<typeof setInterval> | null = null
watch(schedulerAt, () => {
  now.value = Date.now()
})
/** 已经催过刷新的截止时间(意图 + 截止时刻):换了截止时间即重新武装,同一个不会催第二次。 */
const refreshedDeadlines = new Set<string>()

/** 正在等时钟的行:只有退避/冷却且带截止时间的条目参与计时。 */
const waits = computed<{ intentId: string; at: number }[]>(() => {
  const out: { intentId: string; at: number }[] = []
  if (schedulerAt.value !== null) out.push({ intentId: 'scheduler', at: schedulerAt.value })
  for (const item of items.value) {
    if (!COUNTDOWN_REASONS.has(item.blockedReason)) continue
    if (item.nextWakeupAt === null) continue
    out.push({ intentId: item.intentId, at: item.nextWakeupAt })
  }
  return out
})

/** 每条等待行当前该显示的剩余时长;已到点的行不在表内,于是倒计时自然消失。 */
const countdowns = computed<Map<string, string>>(() => {
  const out = new Map<string, string>()
  for (const wait of waits.value) {
    const left = Math.max(0, wait.at - now.value)
    if (left > 0) out.set(wait.intentId, remainingLabel(left))
  }
  return out
})

/** 剩余毫秒 → 本地化文案;向上取整到秒,免得最后不足一秒时提前显示成已到点。 */
function remainingLabel(ms: number): string {
  const total = Math.ceil(ms / 1000)
  const minutes = Math.floor(total / 60)
  if (minutes > 0) {
    const seconds = String(total % 60).padStart(2, '0')
    return t('queue.countdown.minutesSeconds', { minutes, seconds })
  }
  return t('queue.countdown.seconds', { seconds: total })
}

function deadlineKey(wait: { intentId: string; at: number }): string {
  return `${wait.intentId}@${wait.at}`
}

function stopTicker(): void {
  if (ticker === null) return
  clearInterval(ticker)
  ticker = null
}

/*
 * 单一计时器驱动所有行:只在还有未到点的等待时运行,新投影到达、条目离开退避/冷却或
 * 页面卸载都会把它停掉,不会留下串行倒计时或卸载后的副作用。
 */
watch(
  [waits, now],
  () => {
    const live = new Set(waits.value.map(deadlineKey))
    for (const key of refreshedDeadlines) {
      if (!live.has(key)) refreshedDeadlines.delete(key)
    }

    let due = false
    let pending = false
    for (const wait of waits.value) {
      if (wait.at > now.value) {
        pending = true
        continue
      }
      const key = deadlineKey(wait)
      if (refreshedDeadlines.has(key)) continue
      refreshedDeadlines.add(key)
      due = true
    }

    if (pending) {
      if (ticker === null) {
        ticker = setInterval(() => {
          now.value = Date.now()
        }, TICK_MS)
      }
    } else {
      stopTicker()
    }

    if (due) emit('refresh')
  },
  { immediate: true },
)

onUnmounted(stopTicker)
</script>

<template>
  <section class="queue-page" data-testid="queue-page">
    <header class="queue-head">
      <button type="button" class="queue-back" data-testid="queue-back" @click="emit('close')">
        ‹ {{ t('queue.back') }}
      </button>
      <h2 class="queue-title">{{ t('queue.title') }}</h2>
      <span class="queue-state" :class="`queue-state-${detail?.state ?? 'idle'}`">
        {{ t(`queue.state.${detail?.state ?? 'idle'}` as never) }}
      </span>
      <div class="queue-head-actions">
        <button
          v-if="detail?.state === 'idle'"
          type="button"
          class="queue-btn"
          data-testid="queue-start"
          @click="emit('start')"
        >
          {{ t('intent.automation.start.label') }}
        </button>
        <button
          v-else-if="detail"
          type="button"
          class="queue-btn"
          data-testid="queue-pause"
          @click="emit('control', paused ? 'resume' : 'pause')"
        >
          {{ paused ? t('queue.control.resume') : t('queue.control.pause') }}
        </button>
        <button type="button" class="queue-btn" data-testid="queue-refresh" @click="refresh">
          {{ t('queue.refresh') }}
        </button>
        <button
          v-if="detail && detail.state !== 'idle'"
          class="queue-btn queue-btn-danger"
          type="button"
          data-testid="queue-stop"
          @click="confirm = 'stop'"
        >
          {{ t('intent.automation.stop.label') }}
        </button>
      </div>
    </header>
    <section v-if="schedule" class="queue-schedule" data-testid="queue-schedule">
      <div class="queue-row-main">
        <strong>{{ t('queue.scheduler.session') }}</strong>
        <code :title="schedule.id">{{ schedule.id.slice(0, 8) }}</code>
        <span
          class="queue-state"
          :class="'scheduler-' + schedule.phase"
          data-testid="scheduler-phase"
          >{{ t(`queue.scheduler.phase.${schedule.phase}` as never) }}</span
        >
        <button
          type="button"
          class="queue-btn check-now"
          :disabled="!canCheck"
          data-testid="queue-check"
          @click="emit('control', 'check_now')"
        >
          {{ t('queue.scheduler.check') }}
        </button>
      </div>
      <div v-if="schedulerAt !== null" class="queue-row-main" data-testid="scheduler-deadline">
        {{ t('queue.nextWakeup.label') }} <strong>{{ whenLabel(schedulerAt) }}</strong>
        <span class="queue-countdown">{{ schedulerRemaining }}</span>
        <span v-if="latest?.wakeReason === 'early'" class="queue-detail">{{
          t('queue.scheduler.early')
        }}</span>
      </div>
      <div v-if="completed" class="queue-last" data-testid="scheduler-last">
        {{ t('queue.scheduler.round', { n: completed.roundNo }) }} ·
        {{ t(`queue.scheduler.outcome.${completed.outcome}` as never) }}
        <span v-if="completed.summary"> · {{ completed.summary }}</span>
      </div>
    </section>
    <nav v-if="schedule" class="queue-tabs">
      <button
        v-for="name in tabs"
        :key="name"
        type="button"
        :aria-pressed="tab === name"
        :data-testid="`queue-tab-${name}`"
        @click="tab = name"
      >
        {{ t(`queue.scheduler.${name}` as never) }}
        <span v-if="name === 'items'">{{ items.length }}</span>
      </button>
    </nav>
    <section v-if="tab === 'history'" class="queue-history">
      <p v-if="!schedule?.rounds.length" class="queue-hint">{{ t('queue.scheduler.empty') }}</p>
      <article v-for="r in schedule?.rounds" :key="r.roundNo" data-testid="scheduler-round">
        <time>{{ timeLabel(r.startedAt) }}</time>
        <div>
          <strong>{{ t('queue.scheduler.round', { n: r.roundNo }) }}</strong> ·
          {{ t(`queue.scheduler.trigger.${r.trigger}` as never) }}
          <div>
            {{
              r.outcome
                ? t(`queue.scheduler.outcome.${r.outcome}` as never)
                : t('queue.scheduler.phase.checking')
            }}
            <span v-if="r.summary"> · {{ r.summary }}</span>
          </div>
          <code v-if="r.agentSessionId" :title="r.agentSessionId" class="queue-agent-id">{{
            t('queue.scheduler.agent', { id: r.agentSessionId.slice(-8) })
          }}</code>
          <small v-if="r.nextCheckAt"
            >{{ t('queue.nextWakeup.label') }} {{ timeLabel(r.nextCheckAt) }}</small
          >
        </div>
      </article>
    </section>
    <section v-else-if="tab === 'session'" class="queue-transcript">
      <div class="queue-row-main">
        <code
          v-if="detail?.schedulingSessionId"
          data-testid="queue-agent-id"
          :title="detail.schedulingSessionId"
          >{{ t('queue.scheduler.agent', { id: detail.schedulingSessionId.slice(-8) }) }}</code
        >
        <span class="queue-hint">{{ t('queue.scheduler.readonly') }}</span>
        <button
          v-if="detail?.schedulingSessionId"
          type="button"
          class="queue-btn"
          :disabled="!canCheck"
          data-testid="queue-rebuild"
          @click="confirm = 'rebuild'"
        >
          {{ t('queue.scheduler.rebuild') }}
        </button>
      </div>
      <p v-if="!detail?.schedulingSessionId" class="queue-hint">
        {{ t('queue.scheduler.unbound') }}
      </p>
      <p v-else-if="!transcript" class="queue-hint">
        {{ t('automation.execution.session.loading') }}
      </p>
      <p v-else-if="!messages.length" class="queue-hint">
        {{ t('automation.execution.session.noRecord') }}
      </p>
      <ChatMessages
        v-else
        :messages="messages"
        :has-active-session="true"
        :actionable-permission-id="null"
      />
    </section>
    <template v-else>
      <p v-if="isEmpty" class="queue-hint" data-testid="queue-empty">{{ t('queue.empty') }}</p>

      <ul v-else class="queue-list">
        <li v-for="item in items" :key="item.intentId" class="queue-row" data-testid="queue-row">
          <div class="queue-row-main">
            <button
              type="button"
              class="queue-row-title"
              @click="emit('select-intent', item.intentId)"
            >
              {{ item.title }}
            </button>
            <span class="queue-badge">{{ item.priority }}</span>
            <span v-if="item.parked" class="queue-badge queue-badge-parked">
              {{ t('queue.badge.parked') }}
            </span>
            <span v-if="item.forceSkipped" class="queue-badge queue-badge-skipped">
              {{ t('queue.badge.skipped') }}
            </span>
          </div>

          <dl class="queue-facts">
            <div class="queue-fact">
              <dt>{{ t('queue.field.blocked') }}</dt>
              <dd data-testid="queue-blocked">
                {{ reasonLabel(item.blockedReason) }}
                <span v-if="item.blockedDetail" class="queue-detail"
                  >— {{ item.blockedDetail }}</span
                >
                <!-- 位次只在并发闸门挡住本条意图时由服务端给出;为空即不渲染,
                   不留占位、也不沿用上一轮的旧名次。 -->
                <span
                  v-if="item.queuePosition !== null"
                  class="queue-position"
                  data-testid="queue-position"
                >
                  {{ t('queue.field.position', { position: item.queuePosition }) }}
                </span>
              </dd>
            </div>
            <div class="queue-fact">
              <dt>{{ t('queue.field.nextWakeup') }}</dt>
              <dd data-testid="queue-wakeup">
                {{ whenLabel(item.nextWakeupAt) }}
                <span
                  v-if="countdowns.get(item.intentId)"
                  class="queue-countdown"
                  data-testid="queue-countdown"
                >
                  {{ countdowns.get(item.intentId) }}
                </span>
              </dd>
            </div>
            <div class="queue-fact">
              <dt>{{ t('queue.field.lastDecision') }}</dt>
              <dd data-testid="queue-last-decision">
                {{ actionLabel(item.lastAction) }}
                <span class="queue-detail">({{ timeLabel(item.lastDecidedAt) }})</span>
              </dd>
            </div>
            <div class="queue-fact">
              <dt>{{ t('queue.field.attempts') }}</dt>
              <dd data-testid="queue-attempts">
                {{
                  t('queue.field.attemptsValue', {
                    attempts: item.attemptCount,
                    backoffs: item.backoffCount,
                  })
                }}
              </dd>
            </div>
            <div v-if="item.parked" class="queue-fact">
              <dt>{{ t('queue.field.parkReason') }}</dt>
              <dd data-testid="queue-park-reason">
                {{ reasonLabel(item.parkReason ?? '') }}
                <span v-if="item.parkDetail" class="queue-detail">— {{ item.parkDetail }}</span>
              </dd>
            </div>
          </dl>

          <div class="queue-row-actions">
            <button
              v-if="item.parked"
              type="button"
              class="queue-btn"
              data-testid="queue-unpark"
              @click="emit('control', 'unpark', item.intentId)"
            >
              {{ t('queue.control.unpark') }}
            </button>
            <button
              type="button"
              class="queue-btn"
              data-testid="queue-skip"
              @click="emit('control', item.forceSkipped ? 'unskip' : 'force_skip', item.intentId)"
            >
              {{ item.forceSkipped ? t('queue.control.unskip') : t('queue.control.forceSkip') }}
            </button>
            <button
              type="button"
              class="queue-btn"
              data-testid="queue-override-continue"
              @click="emit('control', 'override_continue', item.intentId)"
            >
              {{ t('queue.control.overrideContinue') }}
            </button>
            <button
              type="button"
              class="queue-btn queue-btn-danger"
              data-testid="queue-override-block"
              @click="emit('control', 'override_block', item.intentId)"
            >
              {{ t('queue.control.overrideBlock') }}
            </button>
          </div>
        </li>
      </ul>

      <p class="queue-note">{{ t('queue.note') }}</p>
    </template>
    <ConfirmDialog
      :open="!!confirm"
      :title="confirm === 'stop' ? t('intent.automation.stop.label') : t('queue.scheduler.rebuild')"
      :message="
        confirm === 'stop' ? t('queue.scheduler.stopHint') : t('queue.scheduler.rebuildHint')
      "
      :confirm-label="
        confirm === 'stop' ? t('intent.automation.stop.label') : t('queue.scheduler.rebuild')
      "
      :cancel-label="t('common.action.cancel.label')"
      danger
      @confirm="confirmAction"
      @cancel="confirm = null"
    />
  </section>
</template>

<style scoped>
.queue-page {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  overflow-y: auto;
  height: 100%;
}
.queue-head {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.queue-back {
  background: none;
  border: none;
  color: var(--c-primary-text);
  cursor: pointer;
  font-size: 14px;
  padding: 0;
}
.queue-title {
  font-size: 16px;
  font-weight: 600;
  margin: 0;
}
.queue-state {
  font-size: 12px;
  padding: 2px 8px;
  border-radius: 10px;
  background: var(--c-hover-strong);
  color: var(--c-text-muted);
}
.queue-state-developing,
.queue-state-running {
  color: var(--c-success-text);
}
.queue-state-paused,
.queue-state-awaiting_gate {
  color: var(--c-warning-text);
}
.queue-schedule {
  padding: 14px 16px;
  display: grid;
  gap: 10px;
  background: var(--c-card);
  border: 1px solid var(--c-border);
  border-radius: 10px;
  font-size: 14px;
}
.queue-schedule code,
.queue-history time,
.queue-history code,
.queue-transcript code,
.queue-history small,
.queue-last {
  color: var(--c-text-muted);
  font-size: 12px;
}
.queue-last,
.queue-history article {
  overflow-wrap: anywhere;
  line-height: 1.6;
}
.queue-schedule strong,
.queue-history time {
  font-variant-numeric: tabular-nums;
}
.queue-schedule .check-now {
  margin-left: auto;
  padding: 6px 12px;
  color: var(--c-primary-text);
  border-color: var(--c-primary);
}
.queue-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.scheduler-sleeping {
  color: var(--c-primary-text);
}
.scheduler-checking,
.scheduler-dispatching {
  color: var(--c-success-text);
}
.scheduler-recovering,
.scheduler-paused {
  color: var(--c-warning-text);
}
.queue-tabs {
  display: flex;
  gap: 16px;
  border-bottom: 1px solid var(--c-border);
  flex-wrap: wrap;
}
.queue-tabs button {
  color: var(--c-text-muted);
  font: inherit;
  font-size: 14px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: none;
  padding: 6px 0;
  cursor: pointer;
}
.queue-tabs button[aria-pressed='true'] {
  color: var(--c-primary-text);
  border-color: var(--c-primary);
  font-weight: 600;
}
.queue-history article {
  display: flex;
  gap: 8px 16px;
  flex-wrap: wrap;
  padding: 12px 0;
  border-bottom: 1px solid var(--c-border);
  font-size: 13px;
}
.queue-agent-id {
  margin-right: 12px;
}
.queue-history article > div {
  flex: 1 1 240px;
}
.queue-transcript {
  display: flex;
  flex-direction: column;
  min-height: 240px;
  flex: 1;
}
.queue-transcript :deep(main) {
  padding-bottom: 8px;
}
.queue-head-actions {
  margin-left: auto;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.queue-hint,
.queue-note {
  font-size: 13px;
  color: var(--c-text-muted);
}
.queue-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.queue-row {
  border: 1px solid var(--c-border);
  border-radius: 8px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.queue-row-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.queue-row-title {
  background: none;
  border: none;
  padding: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--c-text);
  cursor: pointer;
  text-align: left;
}
.queue-badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 8px;
  background: var(--c-hover-strong);
  color: var(--c-text-muted);
}
.queue-badge-parked {
  color: var(--c-error-text);
}
.queue-badge-skipped {
  color: var(--c-warning-text);
}
.queue-facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 4px 16px;
  margin: 0;
}
.queue-fact {
  display: flex;
  gap: 6px;
  font-size: 12px;
}
.queue-fact dt {
  color: var(--c-text-muted);
  white-space: nowrap;
}
.queue-fact dd {
  margin: 0;
  color: var(--c-text);
}
.queue-detail {
  color: var(--c-text-muted);
}
.queue-position {
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 8px;
  background: var(--c-hover-strong);
  color: var(--c-warning-text);
  white-space: nowrap;
}
.queue-countdown {
  color: var(--c-warning-text);
  font-variant-numeric: tabular-nums;
}
.queue-row-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.queue-btn {
  font-size: 12px;
  padding: 3px 10px;
  border: 1px solid var(--c-border);
  border-radius: 6px;
  background: var(--c-card);
  color: var(--c-text);
  cursor: pointer;
}
.queue-btn:hover {
  border-color: var(--c-primary);
}
.queue-btn-danger:hover {
  border-color: var(--c-error);
  color: var(--c-error-text);
}
@media (max-width: 720px) {
  .queue-head-actions {
    margin-left: 0;
  }
}
</style>
