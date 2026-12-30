/**
 * Feature handler assembly — slice 1/3 (ADR-0009).
 *
 * Builds the EXHAUSTIVE `HandlerMap` from the per-feature handler modules and
 * returns a `HandlerRegistry`. Because the map is typed `HandlerMap`
 * (`{ [K in ClientToServer['type']]: Handler<K> }`), omitting any message type
 * is a COMPILE-TIME error — `pnpm typecheck` is the missed-handler gate.
 *
 * The map is assembled once at startup (`createHandlerRegistry`); per-connection
 * state stays on `Conn`, shared services on `KernelContext` — both injected at
 * dispatch time, not captured here.
 */
import {
  createHandlerRegistry,
  type HandlerMap,
  type HandlerRegistry,
} from '../transport/handler-registry.js'
import { ping, requestSessionStatus } from './meta/index.js'
import {
  getSettings,
  loadWorkspaceSettingHandler,
  saveSettingsHandler,
  saveWorkspaceSettingHandler,
} from './settings/index.js'
import { autoConfigureAgentsHandler } from './settings/auto-configure-agents.js'
import { syncVendorCliHandler } from './settings/sync-vendor-cli.js'
import {
  fetchProviderModelsHandler,
  probeModelProviderHandler,
} from './settings/model-providers.js'
import { modelProviderSpeedTestHandler } from './settings/speed-test/index.js'
import {
  applySelfUpdateHandler,
  cancelSelfUpdateHandler,
  startSelfUpdateHandler,
} from './updates/index.js'
import {
  getPersonalizedSettings,
  savePersonalizedSettingsHandler,
} from './settings/personalized.js'
import {
  createMcpApiKeyHandler,
  createMyMcpApiKeyHandler,
  listMcpApiKeysHandler,
  listMyMcpApiKeysHandler,
  resetMyMcpApiKeyHandler,
  revokeMcpApiKeyHandler,
  revokeMyMcpApiKeyHandler,
  updateMcpApiKeyHandler,
} from './settings/mcp-api-keys.js'
import { permissionResponse } from './permissions/index.js'
import { addWorkspaceHandler, removeWorkspaceHandler } from './workspaces/index.js'
import {
  cancelWorkspaceDirectorySelectionHandler,
  selectWorkspaceDirectoryHandler,
} from './workspaces/directory-picker.js'
import {
  createSession,
  createWorkSession,
  deleteSession,
  getSessionCounts,
  listCommandsHandler,
  listSessions,
  renameSession,
  selectSession,
  setMode,
  setSessionAgentHandler,
  rebindViewHandler,
  stopRunHandler,
  userPrompt,
} from './works/index.js'
import { requestActivitySnapshot } from './works/activity-snapshot.js'
import {
  deleteIntent,
  deleteIntentSession,
  createIntent,
  startIntentSession,
  discussionToIntent,
  listIntentLogsHandler,
  listIntentSessions,
  listIntentsHandler,
  newIntentSession,
  openIntentSession,
  openSpecSession,
  openSpecReviewSession,
  refineIntent,
  resetIntentSession,
  renameIntentSession,
  setIntentAutomate,
  setIntentGitInfo,
  startIntentRelay,
  setIntentImpactLevel,
  setIntentSpecMode,
  startWorkflowHandler,
  getQueueDetailHandler,
  getSchedulerTranscriptHandler,
  queueControlHandler,
  startDevelopment,
  restartWorkSession,
  stopWorkflowHandler,
  createPrHandler,
  linkIntentPrHandler,
  syncIntentPrStatusHandler,
  updateIntentContent,
  updateIntentDepsHandler,
  updateIntentStatus,
} from './intents/index.js'
import { repairIntentWorktree } from './intents/worktree-repair.js'
import { getParkRecoveryStatsHandler } from './intents/park-recovery.js'
import {
  approveSpecHandler,
  revokeSpecApprovalHandler,
  readSpecHandler,
  resetSpecSessionHandler,
  updateSpecContentHandler,
  writeSpecHandler,
} from './intents/spec.js'
import {
  cancelDiscussion,
  continueDiscussion,
  createDiscussionHandler,
  discussionSpeak,
  listDiscussionsHandler,
  openDiscussion,
  pauseDiscussion,
  resumeDiscussion,
  startDiscussion,
} from './discussions/index.js'
import {
  cancelDeliveryHandler,
  cleanupDeliveryBranchHandler,
  createDeliveryHandler,
  createDeliveryPrHandler,
  getDeliveryDetailHandler,
  initDeliveryBranchHandler,
  listDeliveryLogsHandler,
  syncDeliveryMainlineHandler,
  syncDeliveryPrHandler,
  listDeliveriesHandler,
  linkIntentToDeliveryHandler,
  transitionDeliveryHandler,
  unlinkIntentFromDeliveryHandler,
  updateDeliveryHandler,
} from './deliveries/index.js'
import {
  createAutomationHandler,
  deleteAutomationHandler,
  getExecutionTranscript,
  getAutomationDetailHandler,
  getWorkspaceMcpConfig,
  listAutomationsHandler,
  saveWorkspaceMcpConfig,
  automationRunNow,
  updateAutomationHandler,
} from './automations/index.js'
import { getToolManifest } from './tool-manifest/index.js'
import { login, logout, setAdminPassword, removeAccount, setAdminAccount } from './auth/index.js'
import {
  getUserWorkspaceAccessHandler,
  getWorkspaceAccessorsHandler,
  saveUserWorkspaceAccessHandler,
} from './auth/workspace-access.js'
import { listWaitUserEvents, updateWaitUserEvent } from './user-involve/index.js'
import { startRetentionCleanup } from './user-involve/store.js'
import {
  getTimeRangeStatsHandler,
  getWorkspaceDashboardHandler,
  setWorkspacesAutomationEnabledHandler,
} from './workcenter/index.js'
import { resolveSkillApproval as resolveSkillApprovalImpl } from '../kernel/skill-loader/approval.js'
import { getSkillLinkStatus, installSkillHandler } from './skills/index.js'
import {
  getFileGitStatusHandler,
  listDirHandler,
  readFileHandler,
  searchFilesHandler,
} from './files/index.js'
import { readRuntimeLogHandler } from './logs/index.js'
import { deleteWorkspaceMemoryHandler, listWorkspaceMemoriesHandler } from './memory/handlers.js'
import {
  acknowledgeRobotOutboundHandler,
  acknowledgeRobotWriteCapabilityHandler,
  adminRevokeImIdentityHandler,
  cancelAppRegistrationHandler,
  cancelImIdentityChallengeHandler,
  createImIdentityChallengeHandler,
  createRobotHandler,
  deleteRobotHandler,
  getMyImIdentityHandler,
  listImGroupWorkspaceScopesHandler,
  listImIdentityBindingsHandler,
  listRobotTurnsHandler,
  listRobotsHandler,
  revokeMyImIdentityHandler,
  setImGroupWorkspaceScopesHandler,
  setRobotEnabledHandler,
  setRobotWriteGrantEnabledHandler,
  startAppRegistrationHandler,
  updateRobotHandler,
} from './im/index.js'

/**
 * The complete handler map. One entry per `ClientToServer['type']` — the
 * `HandlerMap` type makes a missing one a compile error (the exhaustiveness
 * gate from ADR-0009).
 */
export const handlerMap: HandlerMap = {
  // meta
  ping,
  request_session_status: requestSessionStatus,
  request_activity_snapshot: requestActivitySnapshot,
  // settings
  get_settings: getSettings,
  save_settings: saveSettingsHandler,
  auto_configure_agents: autoConfigureAgentsHandler,
  sync_vendor_cli: syncVendorCliHandler,
  probe_model_provider: probeModelProviderHandler,
  fetch_provider_models: fetchProviderModelsHandler,
  model_provider_speed_test: modelProviderSpeedTestHandler,
  get_personalized_settings: getPersonalizedSettings,
  save_personalized_settings: savePersonalizedSettingsHandler,
  list_mcp_api_keys: listMcpApiKeysHandler,
  create_mcp_api_key: createMcpApiKeyHandler,
  update_mcp_api_key: updateMcpApiKeyHandler,
  revoke_mcp_api_key: revokeMcpApiKeyHandler,
  list_my_mcp_api_keys: listMyMcpApiKeysHandler,
  create_my_mcp_api_key: createMyMcpApiKeyHandler,
  reset_my_mcp_api_key: resetMyMcpApiKeyHandler,
  revoke_my_mcp_api_key: revokeMyMcpApiKeyHandler,
  load_workspace_setting: loadWorkspaceSettingHandler,
  save_workspace_setting: saveWorkspaceSettingHandler,
  // updates
  start_self_update: startSelfUpdateHandler,
  apply_self_update: applySelfUpdateHandler,
  cancel_self_update: cancelSelfUpdateHandler,
  // permissions
  permission_response: permissionResponse,
  // workspaces
  add_workspace: addWorkspaceHandler,
  remove_workspace: removeWorkspaceHandler,
  select_workspace_directory: selectWorkspaceDirectoryHandler,
  cancel_workspace_directory_selection: cancelWorkspaceDirectorySelectionHandler,
  // sessions
  list_sessions: listSessions,
  get_session_counts: getSessionCounts,
  list_dir: listDirHandler,
  read_file: readFileHandler,
  get_file_git_status: getFileGitStatusHandler,
  search_files: searchFilesHandler,
  // runtime log (read-only tail of the live c3.log)
  read_runtime_log: readRuntimeLogHandler,
  list_commands: listCommandsHandler,
  create_session: createSession,
  create_work_session: createWorkSession,
  select_session: selectSession,
  delete_session: deleteSession,
  rename_session: renameSession,
  set_mode: setMode,
  set_session_agent: setSessionAgentHandler,
  stop_run: stopRunHandler,
  rebind_view: rebindViewHandler,
  user_prompt: userPrompt,
  // intents
  list_intents: listIntentsHandler,
  create_intent: createIntent,
  start_intent_session: startIntentSession,
  open_intent_session: openIntentSession,
  new_intent_session: newIntentSession,
  refine_intent: refineIntent,
  discussion_to_intent: discussionToIntent,
  list_intent_sessions: listIntentSessions,
  list_intent_logs: listIntentLogsHandler,
  rename_intent_session: renameIntentSession,
  delete_intent_session: deleteIntentSession,
  delete_intent: deleteIntent,
  start_development: startDevelopment,
  restart_work_session: restartWorkSession,
  repair_intent_worktree: repairIntentWorktree,
  write_spec: writeSpecHandler,
  approve_spec: approveSpecHandler,
  revoke_spec_approval: revokeSpecApprovalHandler,
  open_spec_session: openSpecSession,
  open_spec_review_session: openSpecReviewSession,
  reset_intent_session: resetIntentSession,
  reset_spec_session: resetSpecSessionHandler,
  read_spec: readSpecHandler,
  update_spec_content: updateSpecContentHandler,
  update_intent_content: updateIntentContent,
  update_intent_status: updateIntentStatus,
  set_intent_automate: setIntentAutomate,
  start_intent_relay: startIntentRelay,
  set_intent_spec_mode: setIntentSpecMode,
  set_intent_impact_level: setIntentImpactLevel,
  set_intent_git_info: setIntentGitInfo,
  update_intent_deps: updateIntentDepsHandler,
  start_workflow: startWorkflowHandler,
  stop_workflow: stopWorkflowHandler,
  get_queue_detail: getQueueDetailHandler,
  get_scheduler_transcript: getSchedulerTranscriptHandler,
  get_park_recovery_stats: getParkRecoveryStatsHandler,
  queue_control: queueControlHandler,
  create_pr: createPrHandler,
  link_intent_pr: linkIntentPrHandler,
  sync_intent_pr_status: syncIntentPrStatusHandler,
  // deliveries (交付 — 作为集成单元, ADR-0036)
  list_deliveries: listDeliveriesHandler,
  create_delivery: createDeliveryHandler,
  get_delivery_detail: getDeliveryDetailHandler,
  list_delivery_logs: listDeliveryLogsHandler,
  update_delivery: updateDeliveryHandler,
  cancel_delivery: cancelDeliveryHandler,
  transition_delivery: transitionDeliveryHandler,
  init_delivery_branch: initDeliveryBranchHandler,
  sync_delivery_mainline: syncDeliveryMainlineHandler,
  // 交付 PR (「交付分支 → 主线」). Workspace members, NOT admins: the forge's own
  // protected branches and approvals are the real gate, and a second one in c3
  // would only duplicate it.
  create_delivery_pr: createDeliveryPrHandler,
  sync_delivery_pr: syncDeliveryPrHandler,
  cleanup_delivery_branch: cleanupDeliveryBranchHandler,
  link_intent_to_delivery: linkIntentToDeliveryHandler,
  unlink_intent_from_delivery: unlinkIntentFromDeliveryHandler,
  // discussions
  list_discussions: listDiscussionsHandler,
  create_discussion: createDiscussionHandler,
  open_discussion: openDiscussion,
  start_discussion: startDiscussion,
  pause_discussion: pauseDiscussion,
  resume_discussion: resumeDiscussion,
  cancel_discussion: cancelDiscussion,
  discussion_speak: discussionSpeak,
  continue_discussion: continueDiscussion,
  // automations
  create_automation: createAutomationHandler,
  list_automations: listAutomationsHandler,
  update_automation: updateAutomationHandler,
  delete_automation: deleteAutomationHandler,
  get_automation_detail: getAutomationDetailHandler,
  get_execution_transcript: getExecutionTranscript,
  automation_run_now: automationRunNow,
  get_workspace_mcp_config: getWorkspaceMcpConfig,
  save_workspace_mcp_config: saveWorkspaceMcpConfig,
  get_tool_manifest: getToolManifest,
  // auth (ADR-0023 runtime slice: basic login + multi-account / unique admin)
  login,
  logout,
  set_admin_password: setAdminPassword,
  remove_account: removeAccount,
  set_admin_account: setAdminAccount,
  get_user_workspace_access: getUserWorkspaceAccessHandler,
  save_user_workspace_access: saveUserWorkspaceAccessHandler,
  get_workspace_accessors: getWorkspaceAccessorsHandler,
  // workspace memory (read-only listing + soft delete; writes stay on the MCP tools)
  list_workspace_memories: listWorkspaceMemoriesHandler,
  delete_workspace_memory: deleteWorkspaceMemoryHandler,
  // wait user involve
  list_wait_user_events: listWaitUserEvents,
  update_wait_user_event: updateWaitUserEvent,
  // workcenter
  get_timerange_stats: getTimeRangeStatsHandler,
  get_workspace_dashboard: getWorkspaceDashboardHandler,
  set_workspaces_automation_enabled: setWorkspacesAutomationEnabledHandler,
  // skill-load gates (mount layer 2/3)
  skill_load_approval_resolve: (_ctx, _conn, msg) => {
    resolveSkillApprovalImpl(msg.requestId, msg.decision)
  },
  // external skill install + link status (2026-06-12)
  get_skill_link_status: getSkillLinkStatus,
  install_skill: installSkillHandler,
  // im chat robots
  list_robots: listRobotsHandler,
  create_robot: createRobotHandler,
  update_robot: updateRobotHandler,
  delete_robot: deleteRobotHandler,
  acknowledge_robot_outbound: acknowledgeRobotOutboundHandler,
  acknowledge_robot_write_capability: acknowledgeRobotWriteCapabilityHandler,
  set_robot_write_grant_enabled: setRobotWriteGrantEnabledHandler,
  set_robot_enabled: setRobotEnabledHandler,
  list_robot_turns: listRobotTurnsHandler,
  get_my_im_identity: getMyImIdentityHandler,
  create_im_identity_challenge: createImIdentityChallengeHandler,
  cancel_im_identity_challenge: cancelImIdentityChallengeHandler,
  revoke_my_im_identity: revokeMyImIdentityHandler,
  admin_revoke_im_identity: adminRevokeImIdentityHandler,
  list_im_identity_bindings: listImIdentityBindingsHandler,
  list_im_group_workspace_scopes: listImGroupWorkspaceScopesHandler,
  set_im_group_workspace_scopes: setImGroupWorkspaceScopesHandler,
  start_app_registration: startAppRegistrationHandler,
  cancel_app_registration: cancelAppRegistrationHandler,
}

/** Assemble the startup handler registry from the exhaustive map. */
export function registerHandlers(): HandlerRegistry {
  startRetentionCleanup()
  return createHandlerRegistry(handlerMap)
}
