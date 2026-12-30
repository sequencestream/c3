<script setup lang="ts">
// App.vue is a thin entry: all controller logic (state, the WebSocket message
// router, and every domain action) lives under `./controls`. `useAppController`
// builds one shared `ctx` object and we destructure it here — the destructured
// refs/computeds stay the SAME reactive objects, so the template below is
// unchanged. See controls/index.ts for the decomposition map.
import AppHeader from './components/AppHeader/AppHeader.vue'
import AddWorkspaceDialog from './components/AddWorkspaceDialog/AddWorkspaceDialog.vue'
import LeftRail from './components/LeftRail/LeftRail.vue'
import WorkspaceListRail from './components/WorkspaceListRail/WorkspaceListRail.vue'
import Login from './pages/login/Login.vue'
import Queue from './pages/queue/Queue.vue'
import AsyncViewLoading from './components/AsyncFallback/AsyncViewLoading.vue'
import AsyncViewError from './components/AsyncFallback/AsyncViewError.vue'
import AsyncOverlayLoading from './components/AsyncFallback/AsyncOverlayLoading.vue'
import AsyncOverlayError from './components/AsyncFallback/AsyncOverlayError.vue'
import {
  computed,
  defineAsyncComponent,
  ref,
  watch,
  type AsyncComponentLoader,
  type Component,
} from 'vue'
import type { SessionInfo } from '@ccc/shared/protocol'
import { useTypedI18n } from './i18n'
import { translateUiError } from './i18n/errors'
import { useAppController } from './controls'
import { useGlobalBrowser } from './controls/global-browser'
import { FILES_CHAT_WIDTH_DEFAULT } from './controls/state'
import type { SpeedTestIntent } from './lib/model-provider-speed-test'
import { usePersistentToggle } from './composables/usePersistentToggle'

// ── 懒加载装配约定 ─────────────────────────────────────────────────────────
// App.vue 是唯一的装配边界:重量级业务页面与低频全局组件都由 defineAsyncComponent
// 包一层动态 import,首次真正渲染时才拉取各自的 chunk。首屏只留登录门、顶栏、toast
// 与当前分支需要的代码;静态 import 仅保留这三者和轻量的 Queue(意图页兄弟视图)。
// 两个门槛必须同时守住,少一个懒加载就不成立:
//   1. 挂载点必须带 v-if——tab 分支天然有,弹窗/覆盖层则以各自的 open/model/状态做门。
//      无条件挂载的 wrapper 一上来就会触发 loader,即使组件内部靠 open 隐藏也照样下载。
//   2. loading/error 走统一兜底(components/AsyncFallback):页面级占住内容区的 flex
//      位置,弹窗级占住同层遮罩,不留白屏、不改布局;失败只静态兜底,不自动重试。
// 条件回到 false 时 wrapper 卸载,再次打开复用已解析的组件与浏览器缓存,不重复下载。
function asyncView<T extends Component>(loader: AsyncComponentLoader<T>): T {
  return defineAsyncComponent<T>({
    loader,
    loadingComponent: AsyncViewLoading,
    errorComponent: AsyncViewError,
  })
}
function asyncOverlay<T extends Component>(loader: AsyncComponentLoader<T>): T {
  return defineAsyncComponent<T>({
    loader,
    loadingComponent: AsyncOverlayLoading,
    errorComponent: AsyncOverlayError,
  })
}

// 业务页面:首次进入对应 tab / workcenter 页面时加载。
const Works = asyncView(() => import('./pages/works/Works.vue'))
const Intents = asyncView(() => import('./pages/intents/Intents.vue'))
const Deliveries = asyncView(() => import('./pages/deliveries/Deliveries.vue'))
const Discussions = asyncView(() => import('./pages/discussions/Discussions.vue'))
const Automations = asyncView(() => import('./pages/automations/Automations.vue'))
const Files = asyncView(() => import('./pages/files/Files.vue'))
const WorkCenter = asyncView(() => import('./pages/workcenter/WorkCenter.vue'))
const Dashboard = asyncView(() => import('./pages/workcenter/components/WorkspaceDashboard.vue'))
const RobotConsole = asyncView(() => import('./pages/workcenter/RobotConsole.vue'))

// 设置页与低频全局组件:首次打开(门控条件转 true)时加载。
const SystemSettingsPage = asyncOverlay(() => import('./pages/systemsettings/SystemSettings.vue'))
const WorkspaceSettingPage = asyncOverlay(
  () => import('./pages/workspacesetting/WorkspaceSetting.vue'),
)
const PersonalizedSettingPage = asyncOverlay(
  () => import('./pages/personalizedsetting/PersonalizedSetting.vue'),
)
const SkillApprovalModal = asyncOverlay(
  () => import('./components/SkillApprovalModal/SkillApprovalModal.vue'),
)
const NewSessionModal = asyncOverlay(
  () => import('./pages/works/components/NewSessionModal/NewSessionModal.vue'),
)
const CreatePrOverlay = asyncOverlay(
  () => import('./components/CreatePrOverlay/CreatePrOverlay.vue'),
)
const CreateIntentOverlay = asyncOverlay(
  () => import('./components/CreateIntentOverlay/CreateIntentOverlay.vue'),
)
const DevStartupOverlay = asyncOverlay(
  () => import('./components/DevStartupOverlay/DevStartupOverlay.vue'),
)
const SpecStartupOverlay = asyncOverlay(
  () => import('./components/SpecStartupOverlay/SpecStartupOverlay.vue'),
)
const AutomationSaveOverlay = asyncOverlay(
  () => import('./components/AutomationSaveOverlay/AutomationSaveOverlay.vue'),
)
const IntentActionErrorDialog = asyncOverlay(
  () => import('./components/IntentActionErrorDialog/IntentActionErrorDialog.vue'),
)
const GateEscapeDialog = asyncOverlay(
  () => import('./components/GateEscapeDialog/GateEscapeDialog.vue'),
)
const CreateIntentDialog = asyncOverlay(
  () => import('./pages/intents/components/CreateIntentDialog/CreateIntentDialog.vue'),
)
const InputDialog = asyncOverlay(() => import('./components/InputDialog/InputDialog.vue'))

import { canOfferLinkExistingPr } from './lib/create-pr-failure'
import { scopedSeedRefs } from './pages/automations/components/AutomationForm/resolveAutomationDefaultAgent'

const { t } = useTypedI18n()

const appController = useAppController()
const globalBrowser = useGlobalBrowser(appController)
const {
  page: globalPage,
  sessions: globalSessions,
  automations: globalAutomations,
  loading: globalLoading,
  paging: globalPaging,
} = globalBrowser

const {
  // ---- auth / connection / top bar ----
  auth,
  authStatus,
  updateStatus,
  selfUpdate,
  startSelfUpdate,
  applySelfUpdate,
  status,
  workspaces,
  currentWorkspace,
  HEADER_TABS,
  activeTab,
  viewMode,
  workcenterPendingCount,
  workspaceRunningSessionCounts,
  globalRunningNonToolSessionCount,
  onSelectTab,
  setViewMode,
  openSettings,
  openPersonalizedSetting,
  openWorkspaceSetting,
  addWorkspace,
  addWorkspaceOpen,
  workspaceDirectoryPicker,
  selectWorkspaceDirectory,
  selectWorkspace,
  removeWorkspace,
  // ---- console (Works) ----
  currentSessions,
  activeSessionKind,
  sessionCounts,
  currentSessionPaging,
  sessionStatus,
  activeWorkspace,
  activeSession,
  activeTitle,
  activeVendor,
  activeAgentSwitch,
  activeSessionSource,
  activeSessionReadonly,
  sessionCapabilities,
  hasActiveSession,
  mode,
  modeOptions,
  codexPolicy,
  messages,
  actionablePermId,
  taskModel,
  taskStoreAvailable,
  running,
  activeIsTeam,
  activity,
  currentAgentName,
  reconnecting,
  sideEffectPending,
  currentQueue,
  availableCommands,
  serverSettings,
  composer,
  openNewSession,
  refreshSessions,
  selectSessionKind,
  loadMoreSessions,
  selectSession,
  jumpSessionSource,
  jumpActiveSessionSource,
  deleteSession,
  renameSession,
  setMode,
  setCodexPolicy,
  onSetSessionAgent,
  respond,
  submitAsk,
  refreshStatus,
  onEditQueued,
  onDeleteQueued,
  onSendQueued,
  onSubmit,
  onEnqueue,
  stopRun,
  onContinue,
  listCommands,
  clearViewedSession,
  // ---- deep link (URL hash routing) ----
  pendingDeepLink,
  clearPendingDeepLink,
  // ---- intents ----
  intentsProject,
  requestedIntentId,
  requestedIntentSubTab,
  awaitingIntentSessionBindId,
  openLinkedIntent,
  requestedIntentSessionId,
  requestedWorkcenterEventId,
  currentIntents,
  currentIntentsSdd,
  currentIntentsSpecReviewRequired,
  currentWorkflow,
  intentActionErrorSeq,
  intentActionError,
  intentActionErrorGuidance,
  createPrFailureContext,
  linkIntentPrContext,
  linkIntentPrPending,
  linkIntentPrError,
  linkIntentPrDialogOpen,
  openLinkIntentPrDialog,
  closeLinkIntentPrDialog,
  beginLinkIntentPr,
  intentGateEscape,
  closeIntentGateEscape,
  repairIntentWorktree,
  worktreeBaselineNotices,
  clearWorktreeBaselineNotice,
  createIntentPending,
  intentPrSync,
  closeIntentActionError,
  retryIntentAction,
  intentSpecContent,
  intentSpecLoading,
  intentLogsById,
  intentLogsLoading,
  listIntentLogs,
  setIntentFilter,
  writeSpec,
  approveSpec,
  revokeSpecApproval,
  openSpecSession,
  openSpecReviewSession,
  readIntentSpec,
  resetIntentSession,
  resetSpecSession,
  restartWorkSession,
  startDevelopment,
  selectWorkSession,
  setIntentStatus,
  deleteIntent,
  setIntentAutomate,
  setIntentSpecMode,
  setIntentImpactLevel,
  updateIntentContent,
  saveSpecContent,
  updateIntentDeps,
  createPr,
  linkIntentPr,
  syncIntentPrStatus,
  startIntentRelay,
  startWorkflow,
  stopWorkflow,
  // ---- automation queue page ----
  queuePageOpen,
  currentQueueDetail,
  schedulerTranscript,
  loadSchedulerTranscript,
  openQueuePage,
  closeQueuePage,
  refreshQueueDetail,
  queueControl,
  selectIntentSession,
  createIntent,
  createIntentDialogOpen,
  openCreateIntentDialog,
  closeCreateIntentDialog,
  startIntentSession,
  // ---- deliveries ----
  deliveriesProject,
  currentDeliveries,
  deliveriesNeedsAction,
  activeDeliveryId,
  activeDelivery,
  activeDeliveryPlan,
  activeDeliveryIntents,
  activeDeliveryBranchInit,
  activeDeliveryMainlineAhead,
  activeDeliveryBranchAhead,
  activeDeliverySyncPhase,
  activeDeliveryPr,
  activeDeliveryPrBusy,
  deliveryLogsById,
  deliveryLogsLoading,
  listDeliveryLogs,
  syncDeliveryMainline,
  createDeliveryPr,
  syncDeliveryPr,
  deliveryLinkIntents,
  openDelivery,
  createDelivery,
  updateDelivery,
  cancelDelivery,
  transitionDelivery,
  initDeliveryBranch,
  cleanupDeliveryBranch,
  linkIntentToDelivery,
  unlinkIntentFromDelivery,
  openDeliveryFromIntent,
  onDeliveryMobileBack,
  intentLinkDeliveries,
  pendingStandaloneDelivery,
  loadDeliveriesForLink,
  linkIntentDelivery,
  unlinkIntentDelivery,
  createStandaloneDelivery,
  // ---- discussions ----
  discussionsProject,
  currentDiscussions,
  activeDiscussionId,
  discussionRunState,
  activeDiscussion,
  activeDiscussionRunState,
  discussionMessages,
  researchMessages,
  activeDiscussionPhase,
  discussionLaunch,
  activeDiscussionDispatch,
  discussionInput,
  openDiscussion,
  createDiscussion,
  startDiscussion,
  pauseDiscussion,
  resumeDiscussion,
  cancelDiscussion,
  convertDiscussionToIntent,
  submitDiscussionInput,
  openResearchSession,
  onDiscussionMobileBack,
  // ---- automations ----
  currentAutomations,
  selectedAutomationId,
  selectedAutomation,
  selectedAutomationLogs,
  executionTranscripts,
  automationFormOpen,
  automationFormTarget,
  automationsProject,
  automationTimezone,
  automationEnabled,
  automationEnabledSaving,
  setAutomationEnabled,
  selectedExecutionId,
  automationSaving,
  selectedExecution,
  automationToolManifest,
  automationToolManifestLoading,
  automationToolManifestError,
  hostStatus,
  vendorAvailability,
  vendorCliSyncing,
  sandboxStatus,
  onSelectAutomation,
  openAutomationForm,
  onToggleAutomationEnabled,
  runNowAutomation,
  onLoadExecutionSession,
  onSelectExecution,
  onAutomationMobileBack,
  createAutomation,
  createAutomationFromTemplate,
  importAutomations,
  updateAutomation,
  deleteAutomation,
  onLoadAutomationToolManifest,
  // ---- files ----
  filesProject,
  filesDirs,
  filesExpanded,
  filesLoadingDirs,
  filesGitStatus,
  filesTabs,
  filesActivePath,
  filesActiveTab,
  filesSearchMode,
  filesSearchQuery,
  filesSearchPattern,
  filesSearchResult,
  filesSearchLoading,
  toggleFilesDir,
  refreshFilesTree,
  openFile,
  openFileSearchHit,
  closeFileTab,
  setFilesActiveTab,
  setFilesSearchMode,
  runFileSearch,
  showToast,
  filesBoundSessionId,
  readFilesChatWidth,
  persistFilesChatWidth,
  createFilesChatSession,
  resetFilesChatSession,
  // ---- workcenter ----
  workcenterEvents,
  workcenterHasMore,
  workcenterLoading,
  respondWorkcenter,
  submitAskWorkcenter,
  jumpToSource,
  reloadWorkcenter,
  loadMoreWorkcenter,
  markDoneWorkcenter,
  // ---- workcenter dashboard ----
  workcenterPage,
  dashboardRows,
  dashboardLoading,
  dashboardError,
  dashboardPending,
  setWorkcenterPage,
  // ---- chat robots (global; not scoped to a workspace) ----
  robots,
  selectedRobotId,
  robotTurns,
  robotToolManifest,
  robotToolManifestLoading,
  robotToolManifestError,
  feishuAppRegistration,
  loadRobots,
  selectRobot,
  createRobot,
  updateRobot,
  deleteRobot,
  setRobotEnabled,
  acknowledgeAndEnableRobot,
  acknowledgeRobotWriteGrant,
  setRobotWriteGrantEnabled,
  onLoadRobotToolManifest,
  startFeishuAppRegistration,
  cancelFeishuAppRegistration,
  clearFeishuAppRegistration,
  loadDashboard,
  toggleWorkspaceAutomation,
  // ---- modals ----
  newSessionOpen,
  confirmNewSession,
  openSettingsFromPicker,
  openActionTarget,
  clearActionTarget,
  settingsOpen,
  closeSettings,
  settingsTarget,
  bindingStats,
  saveSettings,
  autoConfigureAgents,
  syncVendorCli,
  probeModelProvider,
  speedTest,
  speedTestAction,
  openSpeedTestDialog,
  closeSpeedTestDialog,
  openSpeedTestReport,
  openSpeedTestCompare,
  closeSpeedTestCompare,
  openSpeedTestHistory,
  closeSpeedTestReport,
  setLocale,
  setTheme,
  setFontScale,
  personalizedSettingOpen,
  personalizedSettings,
  setAdminPassword,
  removeAccount,
  setAdminAccount,
  myMcpApiKeys,
  myMcpApiKeyCreated,
  createMyMcpApiKey,
  resetMyMcpApiKey,
  revokeMyMcpApiKey,
  dismissMyMcpApiKeyReveal,
  myImIdentity,
  imIdentityChallengeCreated,
  createImIdentityChallenge,
  cancelImIdentityChallenge,
  revokeMyImIdentity,
  dismissImIdentityChallengeReveal,
  imIdentityBindings,
  imGroupWorkspaceScopes,
  adminRevokeImIdentity,
  fetchImGroupWorkspaceScopes,
  setImGroupWorkspaceScopes,
  closePersonalizedSetting,
  openSettingsFromPersonalizedSetting,
  workspaceAccessors,
  fetchWorkspaceAccessors,
  userWorkspaceAccess,
  providerProbes,
  fetchUserWorkspaceAccess,
  saveUserWorkspaceAccess,
  openSettingsFromWorkspaceSetting,
  workspaceSettingOpen,
  currentWorkspaceSetting,
  detectedMainBranch,
  resolvedSpecRoot,
  sysExtraMounts,
  vendorModes,
  skillLinkStatuses,
  installingSkillIds,
  parkRecoveryStats,
  parkRecoveryError,
  parkRecoveryLoading,
  workspaceMemories,
  workspaceMemoriesError,
  workspaceMemoriesLoading,
  deletingMemoryIds,
  saveWorkspaceSetting,
  loadParkRecoveryStats,
  loadWorkspaceMemories,
  deleteWorkspaceMemory,
  querySkillLinkStatus,
  installSkill,
  skillApprovalRequest,
  approveSkillLoad,
  cancelSkillLoad,
  dismissSkillApproval,
  // ---- share (three title-bar「分享」buttons) ----
  shareLink,
  // ---- global toast ----
  toast,
  // ---- dev-launch startup overlay ----
  devLaunch,
  specLaunch,
  // ---- create-PR progress overlay ----
  createPrProgress,
  // ---- create-intent progress overlay ----
  createIntentProgress,
} = appController

const workspaceDirectoryError = computed(() => {
  const error = workspaceDirectoryPicker.value?.error
  return error ? translateUiError(error) : null
})

function onGlobalAddWorkspaceConfirm(payload: { workspaceName: string; path: string }): void {
  addWorkspace(payload)
  addWorkspaceOpen.value = false
}

/** 当前工作区 id 解析出的 `WorkspaceInfo`,只供工作区设置页页头展示「正在改哪个
 *  工作区」(名称 + 绝对路径)。列表未到达或 id 无匹配(切换中)时为 null,
 *  设置页据此整块不渲染。身份仍是 id,path 只是展示数据。 */
const currentWorkspaceInfo = computed(
  () => workspaces.value.find((w) => w.name === currentWorkspace.value) ?? null,
)

/** 分享按钮处理:各页标题栏发 `share` 后,在此组装 `ShareTarget`(kind + 当前
 *  workspace + id + title + 已本地化的类型标签)交给 `shareLink` 拼深链复制。
 *  必要数据缺失(无活动会话/意图/讨论或 workspace)时静默忽略。 */
function shareSession(): void {
  const ws = currentWorkspace.value
  const id = activeSession.value
  if (!ws || !id) return
  shareLink({
    kind: 'session',
    workspaceName: ws,
    id,
    title: activeTitle.value,
    typeLabel: t('share.kind.session.label'),
  })
}
function shareIntent(intentId: string): void {
  const ws = intentsProject.value
  const it = currentIntents.value.find((i) => i.id === intentId)
  if (!ws || !it) return
  shareLink({
    kind: 'intent',
    workspaceName: ws,
    id: it.id,
    title: it.title,
    typeLabel: t('share.kind.intent.label'),
  })
}
// ── Gate escapes ──────────────────────────────────────────────────────────
// Each exit is one explicit user decision, executed the moment it is made and
// never remembered: a force-release covers this launch only, and a worktree
// repair is a one-off git action. The dialog closes first so a second refusal
// (a different gate, or the same one still closed) shows as its own event.

/**
 * The intent workspace's main branch: the explicit workspace setting first, the
 * server-side project config next, the probed default last. Named once because
 * both the intents page and the create dialog's branch pre-fill must agree on
 * what "the default" is — two copies of this chain could disagree.
 */
const intentsWorkspaceMainBranch = computed<string | null>(
  () =>
    currentWorkspaceSetting.value?.defaultMainBranch ??
    (intentsProject.value
      ? serverSettings.value?.projectConfigs?.[intentsProject.value]?.defaultMainBranch
      : null) ??
    detectedMainBranch.value ??
    null,
)

/**
 * The default agent that applies INSIDE a given workspace: that workspace's own
 * `defaultAgentId` override when it set one, else the system default. The same chain
 * the server resolves with, mirrored here so the "Auto" hints, the discussion
 * organizer pre-pick and the new-automation form all name the agent a launch would
 * actually use — rather than the system value a workspace has overridden.
 *
 * A workspace that stores no override has no key at all (that is what "inherit"
 * means on the wire), so an absent value legitimately falls through.
 */
function defaultAgentForWorkspace(workspaceName: string | null): string {
  const system = serverSettings.value?.defaultAgentId ?? ''
  if (!workspaceName) return system
  const override = serverSettings.value?.projectConfigs?.[workspaceName]?.defaultAgentId
  return override?.trim() || system
}

/** The effective default agent of the workspace the session surfaces act on. */
const currentDefaultAgentId = computed<string>(() =>
  defaultAgentForWorkspace(currentWorkspace.value),
)
/** The effective default agent of the workspace the discussions page is showing. */
const discussionsDefaultAgentId = computed<string>(() =>
  defaultAgentForWorkspace(discussionsProject.value),
)
/** The scoped candidate chain seeding the new-automation form, folded by the same
 *  rule the runtime resolver uses: the workspace's automation override, then its
 *  default agent when it set one, ahead of the system automation role → system
 *  default. Each link is passed UN-folded so a workspace override can win without
 *  being snapshotted into the system value. */
const automationsSeedAgentRefs = computed<string[]>(() => {
  const system = serverSettings.value
  const ws = automationsProject.value
  const cfg = ws ? system?.projectConfigs?.[ws] : undefined
  return scopedSeedRefs({
    systemRoleRef: system?.automationAgentId,
    workspaceRoleRef: cfg?.automationAgentId,
    workspaceDefaultAgentId: cfg?.defaultAgentId,
    systemDefaultAgentId: system?.defaultAgentId,
  })
})

/** The candidate deliveries the `delivery-context` exit offers, from the ledger. */
const gateEscapeDeliveries = computed(() => {
  const id = intentGateEscape.value?.escape.intentId
  if (!id) return []
  return currentIntents.value.find((i) => i.id === id)?.linkedDeliveries ?? []
})

const showLinkExistingPr = computed(() =>
  canOfferLinkExistingPr(createPrFailureContext.value, currentIntents.value),
)

function onLinkExistingPr(): void {
  const ctx = createPrFailureContext.value
  closeIntentActionError()
  if (!ctx) {
    showToast(t('intent.prLink.contextMissing'))
    return
  }
  openLinkIntentPrDialog(ctx)
}

function onConfirmLinkIntentPr(prReference: string): void {
  const ctx = linkIntentPrContext.value
  if (!ctx) {
    showToast(t('intent.prLink.contextMissing'))
    return
  }
  beginLinkIntentPr()
  linkIntentPr(ctx.intentId, prReference, ctx.deliveryId)
}

function onForceDependencyGate(intentId: string): void {
  closeIntentGateEscape()
  startDevelopment(intentId, false, { forceDependencyGate: true })
}

// worktree 基线提示上的两个显式出口。提示本身不阻断任何操作,所以这里只发动作,
// 提示由 `intent_worktree_repair_result` 回来时撤掉。
function onRepairWorktree(intentId: string, mode: 'rebuild' | 'merge'): void {
  repairIntentWorktree(intentId, mode)
}

function onChooseDeliveryContext(intentId: string, deliveryId: string): void {
  closeIntentGateEscape()
  startDevelopment(intentId, false, { deliveryId })
}

function shareDiscussion(): void {
  const ws = discussionsProject.value
  const d = activeDiscussion.value
  if (!ws || !d) return
  shareLink({
    kind: 'discussion',
    workspaceName: ws,
    id: d.id,
    title: d.title,
    typeLabel: t('share.kind.discussion.label'),
  })
}

/** Fulfill an intent deep link: called when Intents.vue consumes requestedIntentId.
 *  Marks the link as fulfilled so the ready-handler timeout won't fire. */
function onRequestedIntentConsumed(): void {
  if (pendingDeepLink?.value?.kind === 'intent') {
    clearPendingDeepLink()
  }
  requestedIntentId.value = null
}

/** 队列页点击某条意图:关闭队列页并在意图页选中它(队列页是意图页的兄弟视图)。 */
function onQueueSelectIntent(intentId: string): void {
  closeQueuePage()
  requestedIntentId.value = intentId
}

/* 工作区列表在桌面端常驻，只保留展开/收缩形态；偏好经 localStorage 在本机记忆。 */
const workspaceListExpanded = usePersistentToggle('c3.workspaceListExpanded', true)

/** Files 内嵌 ChatColumn 的分隔条宽度(像素,per-workspace,仅 localStorage)。切换
 *  workspace 时从持久化读回;拖拽/键盘调节后写回。仅本地,不进服务端配置。 */
const filesChatWidth = ref(FILES_CHAT_WIDTH_DEFAULT)
watch(
  filesProject,
  (ws) => {
    if (ws) filesChatWidth.value = readFilesChatWidth(ws)
  },
  { immediate: true },
)
// Closing settings also drops any one-shot locate target that was never acted on,
// so the next open lands wherever the user left the panel — not on an old deep link.
// `closeSettings` additionally drops any still-revealed plaintext API key.
function onCloseSettings(): void {
  closeSettings()
  clearActionTarget()
}

/** 已提交快照里的 provider 列表,单独取一份给测速当候选。 */
const savedModelProviders = computed(() => serverSettings.value?.modelProviders ?? [])

/**
 * 测速面板上抛的意图在这里落到具体动作。
 *
 * 每条 `start` 都不带 URL、密钥与方言——它们由服务端从已保存的 provider 读出。这里
 * 只搬运用户明确选中的四件事:哪条 provider、哪个协议槽、哪个模型、跑几次。
 */
function onSpeedTest(intent: SpeedTestIntent): void {
  switch (intent.kind) {
    case 'open':
      openSpeedTestDialog(intent.providerId)
      break
    case 'close':
      closeSpeedTestDialog()
      break
    case 'start':
      speedTestAction({
        action: 'start',
        providerId: intent.providerId,
        protocolType: intent.protocolType,
        model: intent.model,
        requestCount: intent.requestCount,
      })
      break
    case 'interrupt':
      speedTestAction({ action: 'interrupt', runId: intent.runId })
      break
    case 'retrySave':
      speedTestAction({ action: 'retry_save', runId: intent.runId })
      break
    case 'openReport':
      openSpeedTestReport(intent.providerId)
      break
    case 'closeReport':
      closeSpeedTestReport()
      break
    case 'selectRun':
      speedTestAction({ action: 'detail', runId: intent.runId })
      break
    case 'loadMore':
      speedTestAction({
        action: 'list',
        providerId: intent.providerId,
        offset: intent.offset,
      })
      break
    case 'listProviders':
      // 总入口的候选含已删除的 provider,只能由服务端按历史记录归并,前端排不出来。
      openSpeedTestHistory()
      break
    case 'openCompare':
      openSpeedTestCompare()
      break
    case 'closeCompare':
      closeSpeedTestCompare()
      break
  }
}

/** 系统竖条的工作台入口：三个页面各自独立，切换时统一进入工作台视图。 */
function openWorkcenterPage(page: 'notifications' | 'dashboard' | 'robots'): void {
  globalBrowser.leave()
  setViewMode('workcenter')
  setWorkcenterPage(page)
}

/** 竖条在工作台视图下的回落入口:回到工作区视图。桌面顶栏的旧切换按钮已移除,
 *  工作台里若没有这一条,用户就再也回不去工作区。 */
function enterWorkspaceView(): void {
  globalBrowser.leave()
  setViewMode('workspace')
}

const automationGlobalTitle = computed(() => {
  const cfg = selectedAutomation.value?.config
  return cfg && typeof cfg === 'object' && 'name' in cfg && typeof cfg.name === 'string'
    ? cfg.name
    : (selectedAutomation.value?.cronExpression ?? '')
})

function onFilesChatWidth(px: number): void {
  const ws = filesProject.value
  if (!ws) return
  filesChatWidth.value = px
  persistFilesChatWidth(ws, px)
}
</script>

<template>
  <!-- Login gate (ADR-0023): when the server says this connection is
       unauthenticated, the gate replaces the whole app. The toast lives outside
       the gate (at root) so a "session expired" notice shows over it too. -->
  <Login v-if="authStatus === 'login-required'" />
  <template v-else>
    <!-- 行向壳:#app 是纵向 flex 容器,竖条若作为它的直接子节点会被排到顶栏上方。
        这里显式开一层「竖条 + 主列」的行布局,竖条与主列并列、竖条高度贯通。 -->
    <div class="app-shell">
      <!-- 系统菜单常驻最左侧；工作台三个页面与底部工具均使用独立图标。 -->
      <LeftRail
        :global-page="globalPage"
        :global-running-non-tool-session-count="globalRunningNonToolSessionCount"
        :status="status"
        :workcenter-pending-count="workcenterPendingCount"
        :view-mode="viewMode"
        :workcenter-page="workcenterPage"
        :system-settings-open="settingsOpen"
        :personalized-setting-open="personalizedSettingOpen"
        :show-logout="authStatus === 'authenticated'"
        :update-status="updateStatus"
        :self-update="selfUpdate"
        @open-global="globalBrowser.open"
        @select-workcenter-page="openWorkcenterPage"
        @enter-workspace="enterWorkspaceView"
        @open-settings="openSettings"
        @open-personalized-setting="openPersonalizedSetting"
        @start-self-update="startSelfUpdate"
        @apply-self-update="applySelfUpdate"
        @logout="auth.logout"
      />

      <!-- Workspace 列表紧邻系统菜单右侧，桌面端始终展示，只允许展开或收缩。 -->
      <WorkspaceListRail
        v-if="!globalPage && viewMode === 'workspace' && !settingsOpen && !personalizedSettingOpen"
        id="ws-list-rail"
        :workspaces="workspaces"
        :current-workspace-name="currentWorkspace"
        :workspace-running-session-counts="workspaceRunningSessionCounts"
        :expanded="workspaceListExpanded"
        @toggle-expanded="workspaceListExpanded = !workspaceListExpanded"
        @select-workspace="selectWorkspace"
        @request-add-workspace="addWorkspaceOpen = true"
        @remove-workspace="removeWorkspace"
      />

      <div class="app-main">
        <AppHeader
          v-if="!globalPage"
          v-model:add-workspace-open="addWorkspaceOpen"
          :workspace-directory-picker="workspaceDirectoryPicker"
          :workspaces="workspaces"
          :current-workspace="currentWorkspace"
          :status="status"
          :tabs="HEADER_TABS"
          :active-tab="activeTab"
          :tabs-enabled="currentWorkspace !== null"
          :workspace-setting-open="workspaceSettingOpen"
          :view-mode="viewMode"
          :workcenter-page="workcenterPage"
          :workcenter-badge-count="workcenterPendingCount"
          :show-logout="authStatus === 'authenticated'"
          :update-status="updateStatus"
          :self-update="selfUpdate"
          @select-tab="onSelectTab"
          @update:view-mode="setViewMode"
          @select-workcenter-page="setWorkcenterPage"
          @open-settings="openSettings"
          @open-personalized-setting="openPersonalizedSetting"
          @open-workspace-setting="openWorkspaceSetting"
          @add-workspace="addWorkspace"
          @select-workspace-directory="selectWorkspaceDirectory"
          @select-workspace="selectWorkspace"
          @remove-workspace="removeWorkspace"
          @start-self-update="startSelfUpdate"
          @apply-self-update="applySelfUpdate"
          @logout="auth.logout"
        />

        <header v-if="globalPage" class="global-context">
          <strong>{{
            t(globalPage === 'sessions' ? 'globalBrowser.sessions' : 'globalBrowser.automations')
          }}</strong>
          <span>{{
            globalPage === 'sessions'
              ? activeSession
                ? activeTitle
                : t('globalBrowser.select')
              : selectedAutomation
                ? automationGlobalTitle
                : t('globalBrowser.select')
          }}</span>
          <span v-if="globalPage === 'sessions' && activeSession" class="global-workspace">{{
            activeWorkspace
          }}</span>
          <span
            v-if="globalPage === 'automations' && selectedAutomation"
            class="global-workspace"
            >{{ automationsProject }}</span
          >
        </header>
        <nav class="global-mobile-nav">
          <button type="button" @click="enterWorkspaceView">
            {{ t('nav.viewMode.workspace') }}
          </button>
          <button type="button" @click="globalBrowser.open('sessions')">
            {{ t('globalBrowser.sessions') }}
          </button>
          <button type="button" @click="globalBrowser.open('automations')">
            {{ t('globalBrowser.automations') }}
          </button>
        </nav>
        <div class="body">
          <template v-if="viewMode === 'workspace'">
            <Works
              v-if="activeTab === 'console'"
              ref="composer"
              :current-workspace="currentWorkspace"
              :global-sessions="globalPage === 'sessions' ? globalSessions : undefined"
              :global-loading="globalLoading"
              :global-paging="globalPaging"
              :is-admin="auth.isAdmin.value"
              :sessions="currentSessions"
              :active-session-kind="activeSessionKind"
              :session-counts="sessionCounts"
              :show-tool-sessions="serverSettings?.showToolSessions === true"
              :sessions-has-more="currentSessionPaging.hasMore"
              :sessions-exhausted="currentSessionPaging.exhausted"
              :session-status="sessionStatus"
              :active-workspace="activeWorkspace"
              :active-session="activeSession"
              :active-title="activeTitle"
              :vendor="activeVendor"
              :agent-switch="activeAgentSwitch"
              :source-label="activeSessionSource?.label ?? null"
              :vendor-session-caps="sessionCapabilities ?? undefined"
              :has-active-session="hasActiveSession"
              :mode="mode"
              :mode-options="modeOptions"
              :codex-policy="codexPolicy"
              :messages="messages"
              :actionable-permission-id="actionablePermId"
              :task-model="taskModel"
              :has-task-store="taskStoreAvailable"
              :running="running"
              :team-active="activeIsTeam"
              :connection="status"
              :activity="activity"
              :current-agent-name="currentAgentName"
              :reconnecting="reconnecting"
              :side-effect-pending="sideEffectPending"
              :readonly-session="activeSessionReadonly"
              :queue="currentQueue"
              :available-commands="availableCommands"
              @create-session="openNewSession"
              @refresh-sessions="
                () =>
                  globalPage === 'sessions'
                    ? globalBrowser.requestSessions()
                    : refreshSessions(currentWorkspace)
              "
              @select-session-kind="selectSessionKind"
              @load-more-sessions="
                (workspaceName?: string) =>
                  globalPage === 'sessions'
                    ? globalBrowser.requestSessions(true, workspaceName)
                    : loadMoreSessions(currentWorkspace)
              "
              @select-session="
                (path: string, session: SessionInfo) =>
                  globalPage === 'sessions'
                    ? globalBrowser.selectSession({ ...session, workspaceName: path })
                    : selectSession(path, session.sessionId, session)
              "
              @jump-session-source="jumpSessionSource"
              @delete-session="deleteSession"
              @rename-session="renameSession"
              @set-mode="setMode"
              @set-codex-policy="setCodexPolicy"
              @set-session-agent="onSetSessionAgent"
              @open-source="jumpActiveSessionSource"
              @share="shareSession"
              @respond="respond"
              @submit-ask="submitAsk"
              @refresh="refreshStatus"
              @edit-queued="onEditQueued"
              @delete-queued="onDeleteQueued"
              @send-queued="onSendQueued"
              @submit="onSubmit"
              @enqueue="onEnqueue"
              @stop="stopRun"
              @continue="onContinue"
              @list-commands="listCommands"
              @mobile-back="clearViewedSession"
              @request-add-workspace="addWorkspaceOpen = true"
            />

            <Queue
              v-else-if="activeTab === 'intents' && intentsProject && queuePageOpen"
              :key="intentsProject"
              :detail="currentQueueDetail"
              :transcript="
                schedulerTranscript?.workspaceName === intentsProject &&
                schedulerTranscript.sessionId === currentQueueDetail?.schedulingSessionId
                  ? schedulerTranscript.items
                  : undefined
              "
              @load-session="loadSchedulerTranscript"
              @start="startWorkflow"
              @stop="stopWorkflow"
              @control="queueControl"
              @refresh="refreshQueueDetail"
              @close="closeQueuePage"
              @select-intent="onQueueSelectIntent"
            />

            <Intents
              v-else-if="activeTab === 'intents' && intentsProject"
              ref="composer"
              :project="intentsProject"
              :intents="currentIntents"
              :sdd-enabled="currentIntentsSdd"
              :spec-review-required="currentIntentsSpecReviewRequired"
              :requested-intent-id="requestedIntentId"
              :requested-intent-sub-tab="requestedIntentSubTab"
              :awaiting-intent-session-bind-id="awaitingIntentSessionBindId"
              :requested-intent-session-id="requestedIntentSessionId"
              :workspace-main-branch="intentsWorkspaceMainBranch"
              :workspace-git-branch-mode="
                currentWorkspaceSetting?.gitBranchMode ??
                (intentsProject
                  ? serverSettings?.projectConfigs?.[intentsProject]?.gitBranchMode
                  : undefined) ??
                'current-branch'
              "
              :deliveries="intentLinkDeliveries"
              :worktree-baseline-notices="worktreeBaselineNotices"
              :standalone-delivery-pending="pendingStandaloneDelivery !== null"
              :automation="currentWorkflow"
              :intent-action-error-seq="intentActionErrorSeq"
              :create-intent-pending="createIntentPending"
              :intent-pr-sync="intentPrSync"
              :intent-spec-content="intentSpecContent"
              :intent-spec-loading="intentSpecLoading"
              :session-status="sessionStatus"
              :intent-logs-by-id="intentLogsById"
              :intent-logs-loading="intentLogsLoading"
              :active-session="activeSession"
              :active-title="activeTitle"
              :has-active-session="hasActiveSession"
              :messages="messages"
              :actionable-permission-id="actionablePermId"
              :task-model="taskModel"
              :has-task-store="taskStoreAvailable"
              :running="running"
              :team-active="activeIsTeam"
              :connection="status"
              :activity="activity"
              :current-agent-name="currentAgentName"
              :reconnecting="reconnecting"
              :side-effect-pending="sideEffectPending"
              :queue="currentQueue"
              :available-commands="availableCommands"
              :vendor="activeVendor"
              :agent-switch="activeAgentSwitch"
              :mode="mode"
              :mode-options="modeOptions"
              :codex-policy="codexPolicy"
              @set-mode="setMode"
              @set-codex-policy="setCodexPolicy"
              @requested-intent-consumed="onRequestedIntentConsumed()"
              @requested-subtab-consumed="requestedIntentSubTab = null"
              @action-target="openActionTarget"
              @requested-intent-session-consumed="requestedIntentSessionId = null"
              @filter="setIntentFilter"
              @repair-worktree="onRepairWorktree"
              @dismiss-worktree-baseline="clearWorktreeBaselineNotice"
              @save-intent-content="updateIntentContent"
              @save-spec-content="saveSpecContent"
              @write-spec="writeSpec"
              @approve-spec="approveSpec"
              @revoke-spec-approval="revokeSpecApproval"
              @open-spec-session="openSpecSession"
              @open-spec-review-session="(id: string) => openSpecReviewSession(id)"
              @open-pr-review-session="selectWorkSession"
              @open-pr-fix-session="selectWorkSession"
              @open-intent-session="selectIntentSession"
              @read-spec="readIntentSpec"
              @list-intent-logs="listIntentLogs"
              @reset-intent-session="resetIntentSession"
              @reset-spec-session="resetSpecSession"
              @restart-work-session="restartWorkSession"
              @start-dev="startDevelopment"
              @open-work-session="selectWorkSession"
              @set-status="setIntentStatus"
              @delete="deleteIntent"
              @set-automate="setIntentAutomate"
              @set-spec-mode="setIntentSpecMode"
              @set-impact-level="setIntentImpactLevel"
              @update-deps="updateIntentDeps"
              @create-pr="createPr"
              @sync-pr-status="syncIntentPrStatus"
              @start-relay="startIntentRelay"
              @open-delivery="
                (id: string) => intentsProject && openDeliveryFromIntent(intentsProject, id)
              "
              @open-link-dialog="loadDeliveriesForLink"
              @link-delivery="linkIntentDelivery"
              @unlink-delivery="unlinkIntentDelivery"
              @standalone-delivery="createStandaloneDelivery"
              @share="shareIntent"
              @start-automation="startWorkflow"
              @stop-automation="stopWorkflow"
              @open-queue="openQueuePage"
              @new-intent="openCreateIntentDialog"
              @start-intent-session="startIntentSession"
              @set-session-agent="onSetSessionAgent"
              @respond="respond"
              @submit-ask="submitAsk"
              @refresh="refreshStatus"
              @edit-queued="onEditQueued"
              @delete-queued="onDeleteQueued"
              @send-queued="onSendQueued"
              @submit="onSubmit"
              @enqueue="onEnqueue"
              @stop="stopRun"
              @continue="onContinue"
              @list-commands="listCommands"
              @mobile-back="clearViewedSession"
            />

            <Deliveries
              v-else-if="activeTab === 'deliveries' && deliveriesProject"
              :deliveries="currentDeliveries"
              :active-id="activeDeliveryId"
              :active-delivery="activeDelivery"
              :active-plan="activeDeliveryPlan"
              :branch-init="activeDeliveryBranchInit"
              :associated-intents="activeDeliveryIntents"
              :intents="deliveryLinkIntents"
              :mainline-ahead="activeDeliveryMainlineAhead"
              :delivery-branch-ahead="activeDeliveryBranchAhead"
              :sync-phase="activeDeliverySyncPhase"
              :delivery-pr="activeDeliveryPr"
              :delivery-pr-busy="activeDeliveryPrBusy"
              :delivery-logs-by-id="deliveryLogsById"
              :delivery-logs-loading-id="deliveryLogsLoading"
              :workspace-git-branch-mode="
                currentWorkspaceSetting?.gitBranchMode ??
                (deliveriesProject
                  ? serverSettings?.projectConfigs?.[deliveriesProject]?.gitBranchMode
                  : undefined) ??
                'current-branch'
              "
              @open="openDelivery"
              @create="createDelivery"
              @update="updateDelivery"
              @cancel="cancelDelivery"
              @transition="(to, confirm) => transitionDelivery(to, confirm)"
              @init-branch="(payload) => initDeliveryBranch(payload)"
              @cleanup-branch="cleanupDeliveryBranch"
              @sync-mainline="syncDeliveryMainline"
              @create-delivery-pr="createDeliveryPr"
              @sync-delivery-pr="syncDeliveryPr"
              @link-intent="linkIntentToDelivery"
              @unlink-intent="unlinkIntentFromDelivery"
              @open-intent="
                (id: string) => deliveriesProject && openLinkedIntent(deliveriesProject, id)
              "
              @open-workspace-settings="openWorkspaceSetting"
              @list-logs="listDeliveryLogs"
              @mobile-back="onDeliveryMobileBack"
            />

            <Discussions
              v-else-if="activeTab === 'discussion' && discussionsProject"
              :discussions="currentDiscussions"
              :active-id="activeDiscussionId"
              :run-state="discussionRunState"
              :active-discussion="activeDiscussion"
              :active-run-state="activeDiscussionRunState"
              :messages="discussionMessages"
              :research-messages="researchMessages"
              :phase="activeDiscussionPhase"
              :launch-action="discussionLaunch"
              :dispatch="activeDiscussionDispatch"
              :input="discussionInput"
              :agents="serverSettings?.agents ?? []"
              :default-agent-id="discussionsDefaultAgentId || null"
              :active-session="activeSession"
              :session-title="activeTitle"
              :session-has-active="hasActiveSession"
              :session-messages="messages"
              :actionable-permission-id="actionablePermId"
              :task-model="taskModel"
              :has-task-store="taskStoreAvailable"
              :running="running"
              :team-active="activeIsTeam"
              :connection="status"
              :activity="activity"
              :current-agent-name="currentAgentName"
              :reconnecting="reconnecting"
              :side-effect-pending="sideEffectPending"
              :queue="currentQueue"
              :available-commands="availableCommands"
              :vendor="activeVendor"
              :agent-switch="activeAgentSwitch"
              @open="openDiscussion"
              @create="createDiscussion"
              @start="startDiscussion"
              @pause="pauseDiscussion"
              @resume="resumeDiscussion"
              @cancel="cancelDiscussion"
              @convert="convertDiscussionToIntent"
              @share="shareDiscussion"
              @update:input="discussionInput = $event"
              @submit-input="submitDiscussionInput"
              @mobile-back="onDiscussionMobileBack"
              @open-research-session="openResearchSession"
              @respond="respond"
              @submit-ask="submitAsk"
              @refresh="refreshStatus"
              @edit-queued="onEditQueued"
              @delete-queued="onDeleteQueued"
              @send-queued="onSendQueued"
              @session-submit="onSubmit"
              @session-enqueue="onEnqueue"
              @stop="stopRun"
              @continue="onContinue"
              @list-commands="listCommands"
            />

            <Automations
              v-else-if="
                activeTab === 'automations' && (automationsProject || globalPage === 'automations')
              "
              :global="globalPage === 'automations'"
              :automations="globalPage === 'automations' ? globalAutomations : currentAutomations"
              :active-id="selectedAutomationId"
              :automation="selectedAutomation"
              :logs="selectedAutomationLogs"
              :transcripts="executionTranscripts"
              :form-open="automationFormOpen"
              :form-target="automationFormTarget"
              :workspace-name="automationsProject ?? ''"
              :timezone="automationTimezone"
              :automation-enabled="automationEnabled"
              :automation-enabled-saving="automationEnabledSaving"
              :execution-id="selectedExecutionId"
              :execution="selectedExecution"
              :tool-manifest="automationToolManifest"
              :tool-manifest-loading="automationToolManifestLoading"
              :tool-manifest-error="automationToolManifestError"
              :vendor-availability="vendorAvailability"
              :agents="serverSettings?.agents ?? []"
              :seed-agent-refs="automationsSeedAgentRefs"
              @refresh="globalBrowser.open('automations')"
              @select="
                globalPage === 'automations'
                  ? globalBrowser.selectAutomation($event)
                  : onSelectAutomation($event)
              "
              @open-form="openAutomationForm"
              @delete-automation="deleteAutomation"
              @toggle-enabled="onToggleAutomationEnabled"
              @set-automation-enabled="setAutomationEnabled"
              @run-now="runNowAutomation"
              @load-session="onLoadExecutionSession"
              @select-execution="onSelectExecution"
              @mobile-back="onAutomationMobileBack"
              @close-form="automationFormOpen = false"
              @create="createAutomation"
              @import-automations="importAutomations"
              @new-from-template="createAutomationFromTemplate"
              @update="updateAutomation"
              @load-tool-manifest="onLoadAutomationToolManifest"
            />

            <Files
              v-else-if="activeTab === 'files' && filesProject"
              ref="composer"
              :dirs="filesDirs"
              :expanded="filesExpanded"
              :loading-dirs="filesLoadingDirs"
              :git-status="filesGitStatus"
              :tabs="filesTabs"
              :active-path="filesActivePath"
              :active-tab="filesActiveTab"
              :search-mode="filesSearchMode"
              :search-query="filesSearchQuery"
              :search-pattern="filesSearchPattern"
              :search-result="filesSearchResult"
              :search-loading="filesSearchLoading"
              :files-bound-session-id="
                filesProject ? (filesBoundSessionId[filesProject] ?? null) : null
              "
              :files-chat-width="filesChatWidth"
              :active-session="activeSession"
              :active-title="activeTitle"
              :vendor="activeVendor"
              :agent-switch="activeAgentSwitch"
              :mode="mode"
              :mode-options="modeOptions"
              :codex-policy="codexPolicy"
              :messages="messages"
              :actionable-permission-id="actionablePermId"
              :task-model="taskModel"
              :has-task-store="taskStoreAvailable"
              :running="running"
              :team-active="activeIsTeam"
              :connection="status"
              :activity="activity"
              :current-agent-name="currentAgentName"
              :reconnecting="reconnecting"
              :side-effect-pending="sideEffectPending"
              :queue="currentQueue"
              :available-commands="availableCommands"
              @toggle-dir="toggleFilesDir"
              @open-file="openFile"
              @open-hit="openFileSearchHit"
              @close-tab="closeFileTab"
              @select-tab="setFilesActiveTab"
              @set-search-mode="setFilesSearchMode"
              @update:search-query="filesSearchQuery = $event"
              @update:search-pattern="filesSearchPattern = $event"
              @run-search="runFileSearch"
              @refresh-tree="refreshFilesTree"
              @toast="showToast"
              @create-files-chat="filesProject && createFilesChatSession(filesProject)"
              @reset-files-chat="filesProject && resetFilesChatSession(filesProject)"
              @files-chat-width="onFilesChatWidth"
              @set-mode="setMode"
              @set-codex-policy="setCodexPolicy"
              @set-session-agent="onSetSessionAgent"
              @respond="respond"
              @submit-ask="submitAsk"
              @refresh="refreshStatus"
              @edit-queued="onEditQueued"
              @delete-queued="onDeleteQueued"
              @send-queued="onSendQueued"
              @submit="onSubmit"
              @enqueue="onEnqueue"
              @stop="stopRun"
              @continue="onContinue"
              @list-commands="listCommands"
            />
          </template>

          <div v-else class="workcenter-view">
            <RobotConsole
              v-if="workcenterPage === 'robots'"
              :robots="robots"
              :turns="robotTurns"
              :selected-id="selectedRobotId"
              :agents="serverSettings?.agents ?? []"
              :is-admin="auth.isAdmin.value"
              :tool-manifest="robotToolManifest"
              :tool-manifest-loading="robotToolManifestLoading"
              :tool-manifest-error="robotToolManifestError"
              :feishu-registration="feishuAppRegistration"
              :workspaces="workspaces"
              :im-identity-bindings="imIdentityBindings"
              :im-group-workspace-scopes="imGroupWorkspaceScopes"
              @select="selectRobot"
              @create="createRobot"
              @update="updateRobot"
              @delete="deleteRobot"
              @enable="acknowledgeAndEnableRobot"
              @disable="(id: string) => setRobotEnabled(id, false)"
              @load-tool-manifest="onLoadRobotToolManifest"
              @admin-revoke-im-identity="adminRevokeImIdentity"
              @load-im-group-scopes="fetchImGroupWorkspaceScopes"
              @save-im-group-scopes="setImGroupWorkspaceScopes"
              @acknowledge-write-grant="acknowledgeRobotWriteGrant"
              @set-write-grant-enabled="setRobotWriteGrantEnabled"
              @start-feishu-registration="startFeishuAppRegistration"
              @cancel-feishu-registration="cancelFeishuAppRegistration"
              @clear-feishu-registration="clearFeishuAppRegistration"
            />

            <Dashboard
              v-else-if="workcenterPage === 'dashboard'"
              :rows="dashboardRows"
              :loading="dashboardLoading"
              :refresh-failed="dashboardError !== null"
              :pending="dashboardPending"
              :is-admin="auth.isAdmin.value"
              @toggle="toggleWorkspaceAutomation"
              @refresh="loadDashboard"
            />

            <WorkCenter
              v-else
              :events="workcenterEvents"
              :has-more="workcenterHasMore"
              :loading="workcenterLoading"
              :current-workspace="currentWorkspace"
              :workspaces="workspaces"
              :requested-event-id="requestedWorkcenterEventId"
              @respond="respondWorkcenter"
              @submit-ask="submitAskWorkcenter"
              @jump-to-source="jumpToSource"
              @reload="reloadWorkcenter"
              @load-more="loadMoreWorkcenter"
              @mark-done="markDoneWorkcenter"
              @requested-event-consumed="requestedWorkcenterEventId = null"
            />
          </div>
        </div>

        <!-- 以下设置页 / 弹窗 / 覆盖层都是懒加载装配点:v-if 既是显示条件,也是异步
         wrapper 的挂载门(见 script 顶部的懒加载约定)。带 open prop 的组件继续传原
         表达式——在 v-if 已放行的分支里它恒为 true,组件内部的关闭/取消协议不变。 -->
        <NewSessionModal
          v-if="newSessionOpen"
          :open="newSessionOpen"
          :agents="serverSettings?.agents ?? []"
          :default-agent-id="currentDefaultAgentId || null"
          :vendor-availability="vendorAvailability"
          @confirm="confirmNewSession"
          @close="newSessionOpen = false"
          @goto-settings="openSettingsFromPicker"
        />

        <SystemSettingsPage
          v-if="settingsOpen"
          :open="settingsOpen"
          :settings="serverSettings"
          :host-status="hostStatus"
          :vendor-availability="vendorAvailability"
          :sandbox-status="sandboxStatus"
          :binding-stats="bindingStats"
          :workspaces="workspaces"
          :target="settingsTarget"
          :user-access-accounts="userWorkspaceAccess?.accounts ?? null"
          :user-access-workspaces="userWorkspaceAccess?.workspaces ?? []"
          :provider-probes="providerProbes"
          :vendor-cli-syncing="vendorCliSyncing"
          :saved-providers="savedModelProviders"
          :speed-test="speedTest"
          @close="onCloseSettings"
          @target-consumed="clearActionTarget"
          @save="saveSettings"
          @auto-configure-agents="autoConfigureAgents"
          @sync-vendor-cli="syncVendorCli"
          @set-password="setAdminPassword"
          @remove-account="removeAccount"
          @set-admin-account="setAdminAccount"
          @reload-user-access="fetchUserWorkspaceAccess"
          @save-user-access="saveUserWorkspaceAccess"
          @provider-probe="probeModelProvider"
          @speed-test="onSpeedTest"
        />

        <PersonalizedSettingPage
          v-if="personalizedSettingOpen"
          :open="personalizedSettingOpen"
          :settings="personalizedSettings"
          :mcp-api-keys="myMcpApiKeys"
          :mcp-api-key-created="myMcpApiKeyCreated"
          :base-url="serverSettings?.baseUrl ?? null"
          :robots="robots"
          :my-im-identity="myImIdentity"
          :im-identity-challenge-created="imIdentityChallengeCreated"
          @close="closePersonalizedSetting"
          @set-ui-lang="setLocale"
          @set-theme="setTheme"
          @set-font-scale="setFontScale"
          @create-mcp-api-key="createMyMcpApiKey"
          @reset-mcp-api-key="(id: string) => resetMyMcpApiKey({ id })"
          @revoke-mcp-api-key="(id: string) => revokeMyMcpApiKey({ id })"
          @dismiss-mcp-api-key-reveal="dismissMyMcpApiKeyReveal"
          @create-im-identity-challenge="createImIdentityChallenge"
          @cancel-im-identity-challenge="cancelImIdentityChallenge"
          @revoke-my-im-identity="revokeMyImIdentity"
          @dismiss-im-identity-reveal="dismissImIdentityChallengeReveal"
          @goto-system-settings="openSettingsFromPersonalizedSetting"
        />

        <WorkspaceSettingPage
          v-if="workspaceSettingOpen"
          :open="workspaceSettingOpen"
          :workspace-setting="currentWorkspaceSetting"
          :detected-main-branch="detectedMainBranch"
          :resolved-spec-root="resolvedSpecRoot"
          :sys-extra-mounts="sysExtraMounts"
          :current-workspace="currentWorkspace"
          :current-workspace-info="currentWorkspaceInfo"
          :vendor-modes="vendorModes"
          :agents="serverSettings?.agents ?? []"
          :system-default-agent-id="serverSettings?.defaultAgentId ?? null"
          :system-work-agent-id="serverSettings?.workAgentId ?? null"
          :link-statuses="skillLinkStatuses"
          :installing-skill-ids="installingSkillIds"
          :park-recovery-stats="parkRecoveryStats"
          :park-recovery-error="parkRecoveryError"
          :park-recovery-loading="parkRecoveryLoading"
          :base-url="serverSettings?.baseUrl ?? null"
          :workspace-accessors="workspaceAccessors"
          :workspace-memories="workspaceMemories"
          :workspace-memories-error="workspaceMemoriesError"
          :workspace-memories-loading="workspaceMemoriesLoading"
          :deleting-memory-ids="deletingMemoryIds"
          :is-admin="auth.isAdmin.value"
          @close="workspaceSettingOpen = false"
          @save="saveWorkspaceSetting"
          @query-link-status="querySkillLinkStatus"
          @install-skill="installSkill"
          @reload-park-recovery="loadParkRecoveryStats"
          @goto-system-settings="openSettingsFromWorkspaceSetting"
          @reload-workspace-accessors="fetchWorkspaceAccessors"
          @reload-memories="loadWorkspaceMemories"
          @delete-memory="deleteWorkspaceMemory"
        />

        <SkillApprovalModal
          v-if="skillApprovalRequest !== null"
          :open="skillApprovalRequest !== null"
          :approval="skillApprovalRequest"
          @approve="approveSkillLoad"
          @cancel="cancelSkillLoad"
          @close="dismissSkillApproval"
        />
      </div>
    </div>
  </template>

  <!-- 全局会话/自动化视图不渲染 AppHeader,新增工作区弹框在此单实例持有。 -->
  <AddWorkspaceDialog
    v-if="globalPage"
    :open="addWorkspaceOpen === true"
    :picker-pending="workspaceDirectoryPicker?.pending === true"
    :picker-error="workspaceDirectoryError"
    :picker-selection="workspaceDirectoryPicker?.selection ?? null"
    @confirm="onGlobalAddWorkspaceConfirm"
    @cancel="addWorkspaceOpen = false"
    @select-directory="selectWorkspaceDirectory"
  />

  <div v-if="toast" class="toast" role="status">{{ toast }}</div>

  <IntentActionErrorDialog
    v-if="intentActionError !== null"
    :open="intentActionError !== null"
    :message="intentActionError ?? ''"
    :guidance="intentActionErrorGuidance"
    :show-link-existing-pr="showLinkExistingPr"
    @close="closeIntentActionError"
    @retry="retryIntentAction"
    @link-existing-pr="onLinkExistingPr"
  />

  <InputDialog
    v-if="linkIntentPrDialogOpen"
    :open="linkIntentPrDialogOpen"
    :title="t('intent.prLink.dialog.title')"
    :placeholder="t('intent.prLink.dialog.placeholder')"
    :confirm-label="
      linkIntentPrPending
        ? t('intent.prLink.dialog.submitting')
        : t('intent.prLink.dialog.confirm.label')
    "
    :cancel-label="t('common.action.cancel.label')"
    :error-message="linkIntentPrError ?? undefined"
    :submitting="linkIntentPrPending"
    @confirm="onConfirmLinkIntentPr"
    @cancel="closeLinkIntentPrDialog"
  />

  <!-- The EXIT a refused launch left the user. Shown instead of the plain error
       dialog above, never alongside it: one refusal, one dialog. Every exit is an
       explicit choice — nothing here happens on its own. -->
  <GateEscapeDialog
    v-if="intentGateEscape"
    :escape="intentGateEscape?.escape ?? null"
    :message="intentGateEscape?.message ?? ''"
    :deliveries="gateEscapeDeliveries"
    @cancel="closeIntentGateEscape"
    @force-dependency="onForceDependencyGate"
    @choose-delivery="onChooseDeliveryContext"
  />

  <!-- 「增加意图」 dialog: base (delivery or branch) + the content that becomes the
       intent's body AND the first turn of its session. Opened by the intent
       list's 「+」; closed by the create result, never by a refusal — a refused
       create keeps the form so the user can fix the base without retyping. -->
  <CreateIntentDialog
    v-if="createIntentDialogOpen"
    :open="createIntentDialogOpen"
    :deliveries="intentLinkDeliveries"
    :main-branch="intentsWorkspaceMainBranch"
    :pending="createIntentPending"
    @confirm="createIntent"
    @cancel="closeCreateIntentDialog"
  />

  <!-- Dev-launch startup overlay (App-global, like the toast): blocks interaction
       immediately while a manual Start-Dev launch is in flight. -->
  <DevStartupOverlay v-if="devLaunch" :model="devLaunch" />
  <SpecStartupOverlay v-if="specLaunch" :model="specLaunch" />

  <!-- Create-PR progress overlay: blocks interaction while a manual 创建 PR runs
       (commit + push + forge call), lighting its four stages. -->
  <CreatePrOverlay v-if="createPrProgress" :model="createPrProgress" />

  <!-- Create-intent progress overlay: covers the create dialog while a with-content
       创建意图 runs (fetch branch + worktree + persist + session), narrating its
       four stages until the console lands on the new intent. -->
  <CreateIntentOverlay v-if="createIntentProgress" :model="createIntentProgress" />

  <!-- Automation save overlay: blocks interaction while a automation create/update is
       in flight (2-4s typical round-trip). -->
  <AutomationSaveOverlay v-if="automationSaving" :saving="automationSaving" />
</template>

<style scoped>
.workcenter-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.toast {
  position: fixed;
  bottom: 24px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 1000;
  max-width: 90vw;
  padding: 10px 16px;
  border-radius: 8px;
  background: #b00020;
  color: #fff;
  font-size: 13px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
}
</style>

<style scoped>
.global-context {
  display: flex;
  align-items: center;
  gap: var(--sp-4);
  padding: var(--sp-4);
  border-bottom: 1px solid var(--c-border);
  min-height: 56px;
}
.global-context span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.global-workspace {
  color: var(--c-text-muted);
  margin-left: auto;
}
.global-mobile-nav {
  display: none;
}
@media (max-width: 767px) {
  .global-mobile-nav {
    display: flex;
    gap: var(--sp-2);
    padding: var(--sp-2);
  }
  .global-mobile-nav button {
    color: var(--c-text);
    background: var(--c-panel);
    border: 1px solid var(--c-border);
    border-radius: var(--radius-sm);
    padding: var(--sp-2);
  }
}
</style>
