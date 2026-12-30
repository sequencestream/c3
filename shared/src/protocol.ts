/**
 * WebSocket wire protocol shared between server and web.
 * Path: /ws
 *
 * This file is the protocol barrel and the single assembly point for the two
 * message unions. Domain contracts live in `./protocol/*.ts` and are re-exported
 * here unchanged, so `@ccc/shared/protocol` stays the one public entry point.
 * Message payloads live in `./protocol/*-messages.ts`; a new message is one arm
 * added below plus its payload type in the owning domain module.
 */

export * from './protocol/activity.js'
export * from './protocol/agent-config.js'
export * from './protocol/model-provider.js'
export * from './protocol/model-provider-speed-test.js'
export * from './protocol/auth.js'
export * from './protocol/automation.js'
export * from './protocol/file.js'
export * from './protocol/consensus.js'
export * from './protocol/delivery.js'
export * from './protocol/discussion.js'
export * from './protocol/intent.js'
export * from './protocol/log.js'
export * from './protocol/memory.js'
export * from './protocol/im-broadcast.js'
export * from './protocol/robot.js'
export * from './protocol/robot-write.js'
export * from './protocol/session.js'
export * from './protocol/settings.js'
export * from './protocol/skill.js'
export * from './protocol/tool-manifest.js'
export * from './protocol/vendor.js'
export * from './protocol/workspace.js'

import type * as ActivityMsg from './protocol/activity-messages.js'
import type * as AuthMsg from './protocol/auth-messages.js'
import type * as AutomationMsg from './protocol/automation-messages.js'
import type * as FileMsg from './protocol/file-messages.js'
import type * as DeliveryMsg from './protocol/delivery-messages.js'
import type * as DiscussionMsg from './protocol/discussion-messages.js'
import type * as IntentMsg from './protocol/intent-messages.js'
import type * as LogMsg from './protocol/log-messages.js'
import type * as MemoryMsg from './protocol/memory-messages.js'
import type * as SpeedTestMsg from './protocol/model-provider-speed-test-messages.js'
import type * as RobotMsg from './protocol/robot-messages.js'
import type * as SessionMsg from './protocol/session-messages.js'
import type * as SettingsMsg from './protocol/settings-messages.js'
import type * as SkillMsg from './protocol/skill-messages.js'
import type * as ToolManifestMsg from './protocol/tool-manifest-messages.js'
import type * as WorkspaceMsg from './protocol/workspace-messages.js'

// Client → Server
export type ClientToServer =
  | SessionMsg.ClientUserPrompt
  | SessionMsg.ClientPermissionResponse
  | SessionMsg.ClientSetMode
  | SessionMsg.ClientSetSessionAgent
  | WorkspaceMsg.ClientAddWorkspace
  | WorkspaceMsg.ClientRemoveWorkspace
  | WorkspaceMsg.ClientSelectWorkspaceDirectory
  | WorkspaceMsg.ClientCancelWorkspaceDirectorySelection
  | SessionMsg.ClientListSessions
  | SessionMsg.ClientGetSessionCounts
  | ActivityMsg.ClientRequestActivitySnapshot
  | SessionMsg.ClientCreateSession
  | SessionMsg.ClientCreateWorkSession
  | SessionMsg.ClientDeleteSession
  | SessionMsg.ClientSelectSession
  | SessionMsg.ClientRenameSession
  | FileMsg.ClientListDir
  | FileMsg.ClientReadFile
  | FileMsg.ClientGetFileGitStatus
  | FileMsg.ClientSearchFiles
  | LogMsg.ClientReadRuntimeLog
  | SessionMsg.ClientStopRun
  | SessionMsg.ClientRebindView
  | SessionMsg.ClientListCommands
  | SettingsMsg.ClientGetSettings
  | SettingsMsg.ClientSaveSettings
  | SettingsMsg.ClientAutoConfigureAgents
  | SettingsMsg.ClientSyncVendorCli
  | SettingsMsg.ClientProbeModelProvider
  | SettingsMsg.ClientFetchProviderModels
  | SpeedTestMsg.ClientModelProviderSpeedTest
  | SettingsMsg.ClientGetPersonalizedSettings
  | SettingsMsg.ClientSavePersonalizedSettings
  | SettingsMsg.ClientListMcpApiKeys
  | SettingsMsg.ClientCreateMcpApiKey
  | SettingsMsg.ClientUpdateMcpApiKey
  | SettingsMsg.ClientRevokeMcpApiKey
  | SettingsMsg.ClientListMyMcpApiKeys
  | SettingsMsg.ClientCreateMyMcpApiKey
  | SettingsMsg.ClientResetMyMcpApiKey
  | SettingsMsg.ClientRevokeMyMcpApiKey
  | SettingsMsg.ClientStartSelfUpdate
  | SettingsMsg.ClientApplySelfUpdate
  | SettingsMsg.ClientCancelSelfUpdate
  | AuthMsg.ClientLogin
  | AuthMsg.ClientLogout
  | AuthMsg.ClientSetAdminPassword
  | AuthMsg.ClientRemoveAccount
  | AuthMsg.ClientSetAdminAccount
  | AuthMsg.ClientGetUserWorkspaceAccess
  | AuthMsg.ClientSaveUserWorkspaceAccess
  | WorkspaceMsg.ClientGetWorkspaceAccessors
  | MemoryMsg.ClientListWorkspaceMemories
  | MemoryMsg.ClientDeleteWorkspaceMemory
  | WorkspaceMsg.ClientLoadWorkspaceSetting
  | WorkspaceMsg.ClientSaveWorkspaceSetting
  | IntentMsg.ClientListIntents
  | IntentMsg.ClientCreateIntent
  | IntentMsg.ClientStartIntentSession
  | IntentMsg.ClientOpenIntentSession
  | IntentMsg.ClientListIntentSessions
  | IntentMsg.ClientListIntentLogs
  | IntentMsg.ClientRenameIntentSession
  | IntentMsg.ClientDeleteIntentSession
  | IntentMsg.ClientDeleteIntent
  | IntentMsg.ClientNewIntentSession
  | IntentMsg.ClientRefineIntent
  | IntentMsg.ClientDiscussionToIntent
  | IntentMsg.ClientStartDevelopment
  | IntentMsg.ClientRepairIntentWorktree
  | IntentMsg.ClientWriteSpec
  | IntentMsg.ClientApproveSpec
  | IntentMsg.ClientRevokeSpecApproval
  | IntentMsg.ClientOpenSpecSession
  | IntentMsg.ClientOpenSpecReviewSession
  | IntentMsg.ClientResetIntentSession
  | IntentMsg.ClientResetSpecSession
  | IntentMsg.ClientRestartWorkSession
  | IntentMsg.ClientReadSpec
  | IntentMsg.ClientUpdateSpecContent
  | IntentMsg.ClientUpdateIntentContent
  | IntentMsg.ClientUpdateIntentStatus
  | IntentMsg.ClientSetIntentAutomate
  | IntentMsg.ClientStartIntentRelay
  | IntentMsg.ClientSetIntentSpecMode
  | IntentMsg.ClientSetIntentImpactLevel
  | IntentMsg.ClientUpdateIntentDeps
  | IntentMsg.ClientSetIntentGitInfo
  | IntentMsg.ClientStartWorkflow
  | IntentMsg.ClientStopWorkflow
  | IntentMsg.ClientGetQueueDetail
  | IntentMsg.ClientGetSchedulerTranscript
  | IntentMsg.ClientGetParkRecoveryStats
  | IntentMsg.ClientQueueControl
  | IntentMsg.ClientCreatePr
  | IntentMsg.ClientLinkIntentPr
  | IntentMsg.ClientSyncIntentPrStatus
  | DeliveryMsg.ClientListDeliveries
  | DeliveryMsg.ClientCreateDelivery
  | DeliveryMsg.ClientGetDeliveryDetail
  | DeliveryMsg.ClientListDeliveryLogs
  | DeliveryMsg.ClientUpdateDelivery
  | DeliveryMsg.ClientCancelDelivery
  | DeliveryMsg.ClientTransitionDelivery
  | DeliveryMsg.ClientInitDeliveryBranch
  | DeliveryMsg.ClientSyncDeliveryMainline
  | DeliveryMsg.ClientCreateDeliveryPr
  | DeliveryMsg.ClientSyncDeliveryPr
  | DeliveryMsg.ClientCleanupDeliveryBranch
  | DeliveryMsg.ClientLinkIntentToDelivery
  | DeliveryMsg.ClientUnlinkIntentFromDelivery
  | DiscussionMsg.ClientListDiscussions
  | DiscussionMsg.ClientCreateDiscussion
  | DiscussionMsg.ClientOpenDiscussion
  | DiscussionMsg.ClientStartDiscussion
  | DiscussionMsg.ClientPauseDiscussion
  | DiscussionMsg.ClientResumeDiscussion
  | DiscussionMsg.ClientCancelDiscussion
  | DiscussionMsg.ClientDiscussionSpeak
  | DiscussionMsg.ClientContinueDiscussion
  | SessionMsg.ClientRequestSessionStatus
  | AutomationMsg.ClientCreateAutomation
  | AutomationMsg.ClientListAutomations
  | AutomationMsg.ClientUpdateAutomation
  | AutomationMsg.ClientDeleteAutomation
  | AutomationMsg.ClientGetAutomationDetail
  | AutomationMsg.ClientGetExecutionTranscript
  | AutomationMsg.ClientAutomationRunNow
  | WorkspaceMsg.ClientGetWorkspaceMcpConfig
  | WorkspaceMsg.ClientSaveWorkspaceMcpConfig
  | ToolManifestMsg.ClientGetToolManifest
  | SkillMsg.ClientSkillLoadApprovalResolve
  | SkillMsg.ClientGetSkillLinkStatus
  | SkillMsg.ClientInstallSkill
  | AutomationMsg.ClientListWaitUserEvents
  | AutomationMsg.ClientUpdateWaitUserEvent
  | WorkspaceMsg.ClientGetTimerangeStats
  | WorkspaceMsg.ClientGetWorkspaceDashboard
  | WorkspaceMsg.ClientSetWorkspacesAutomationEnabled
  | RobotMsg.ClientListRobots
  | RobotMsg.ClientCreateRobot
  | RobotMsg.ClientUpdateRobot
  | RobotMsg.ClientDeleteRobot
  | RobotMsg.ClientAcknowledgeRobotOutbound
  | RobotMsg.ClientSetRobotEnabled
  | RobotMsg.ClientListRobotTurns
  | RobotMsg.ClientAcknowledgeRobotWriteCapability
  | RobotMsg.ClientSetRobotWriteGrantEnabled
  | RobotMsg.ClientGetMyImIdentity
  | RobotMsg.ClientCreateImIdentityChallenge
  | RobotMsg.ClientCancelImIdentityChallenge
  | RobotMsg.ClientRevokeMyImIdentity
  | RobotMsg.ClientAdminRevokeImIdentity
  | RobotMsg.ClientListImIdentityBindings
  | RobotMsg.ClientListImGroupWorkspaceScopes
  | RobotMsg.ClientSetImGroupWorkspaceScopes
  | RobotMsg.ClientStartAppRegistration
  | RobotMsg.ClientCancelAppRegistration
  | SessionMsg.ClientPing

// Server → Client
export type ServerToClient =
  | SessionMsg.ServerReady
  | SessionMsg.ServerSessionStatus
  | SettingsMsg.ServerUpdateStatus
  | SettingsMsg.ServerSelfUpdateState
  | WorkspaceMsg.ServerWorkspaces
  | WorkspaceMsg.ServerWorkspaceDirectorySelection
  | SessionMsg.ServerSessions
  | SessionMsg.ServerSessionCounts
  | ActivityMsg.ServerActivitySnapshot
  | ActivityMsg.ServerActivityDelta
  | FileMsg.ServerDirListed
  | FileMsg.ServerFileRead
  | FileMsg.ServerFileGitStatus
  | FileMsg.ServerFilesSearched
  | LogMsg.ServerRuntimeLog
  | SessionMsg.ServerSessionSelected
  | SessionMsg.ServerSessionStarted
  | SessionMsg.ServerSessionAgentChanged
  | SessionMsg.ServerModeChanged
  | SessionMsg.ServerCommands
  | SettingsMsg.ServerSettings
  | SettingsMsg.ServerAutoConfigureAgentsResult
  | SettingsMsg.ServerVendorCliSyncResult
  | SettingsMsg.ServerModelProviderProbeResult
  | SettingsMsg.ServerProviderModelsResult
  | SpeedTestMsg.ServerModelProviderSpeedTestResult
  | SettingsMsg.ServerPersonalizedSettings
  | SettingsMsg.ServerMcpApiKeys
  | SettingsMsg.ServerMyMcpApiKeys
  | AuthMsg.ServerUserWorkspaceAccess
  | WorkspaceMsg.ServerWorkspaceAccessors
  | MemoryMsg.ServerWorkspaceMemories
  | MemoryMsg.ServerWorkspaceMemoryDeleted
  | WorkspaceMsg.ServerWorkspaceSetting
  | AuthMsg.ServerLoginResult
  | AuthMsg.ServerAdminPasswordResult
  | AuthMsg.ServerAccountOpResult
  | AuthMsg.ServerUnauthenticated
  | IntentMsg.ServerIntents
  | IntentMsg.ServerCreateIntentResult
  | IntentMsg.ServerDevLaunchProgress
  | IntentMsg.ServerIntentWorktreeRepairResult
  | IntentMsg.ServerIntentWorktreeBaselineNotice
  | IntentMsg.ServerSpecLaunchProgress
  | IntentMsg.ServerIntentSessions
  | IntentMsg.ServerIntentLogsList
  | IntentMsg.ServerWorkflowStatus
  | IntentMsg.ServerQueueDetail
  | IntentMsg.ServerSchedulerTranscript
  | IntentMsg.ServerParkRecoveryStats
  | IntentMsg.ServerCreatePrResponse
  | IntentMsg.ServerCreatePrProgress
  | IntentMsg.ServerLinkIntentPrResponse
  | IntentMsg.ServerSyncIntentPrStatusResponse
  | DeliveryMsg.ServerDeliveries
  | DeliveryMsg.ServerCreateDeliveryResult
  | DeliveryMsg.ServerDeliveryDetail
  | DeliveryMsg.ServerDeliveryLogsList
  | DeliveryMsg.ServerDeliveryTransitionFailed
  | DeliveryMsg.ServerDeliveryBranchInitProgress
  | DeliveryMsg.ServerDeliveryBranchInitResult
  | DeliveryMsg.ServerDeliverySyncMainlineProgress
  | DeliveryMsg.ServerDeliverySyncMainlineResult
  | DiscussionMsg.ServerDiscussions
  | DiscussionMsg.ServerDiscussionDetail
  | DiscussionMsg.ServerDiscussionMessage
  | DiscussionMsg.ServerDiscussionRunStatus
  | DiscussionMsg.ServerDiscussionDispatchStatus
  | DiscussionMsg.ServerResearchMessage
  | DiscussionMsg.ServerResearchRunStatus
  | SessionMsg.ServerUserText
  | SessionMsg.ServerAssistantText
  | SessionMsg.ServerNotice
  | SessionMsg.ServerToolUse
  | SessionMsg.ServerToolResult
  | SessionMsg.ServerTaskList
  | SessionMsg.ServerTaskCreated
  | SessionMsg.ServerTaskUpdated
  | SessionMsg.ServerTaskDeleted
  | SessionMsg.ServerPermissionRequest
  | SessionMsg.ServerConsensusAuto
  | SessionMsg.ServerTurnEnd
  | SessionMsg.ServerTeamUpgraded
  | SessionMsg.ServerAgentFailed
  | SessionMsg.ServerAllAgentsFailed
  | SessionMsg.ServerError
  | AutomationMsg.ServerAutomations
  | AutomationMsg.ServerAutomationDetail
  | AutomationMsg.ServerExecutionTranscript
  | AutomationMsg.ServerAutomationExecutionLogs
  | WorkspaceMsg.ServerWorkspaceMcpConfig
  | ToolManifestMsg.ServerToolManifest
  | AutomationMsg.ServerWaitUserEvents
  | SkillMsg.ServerSkillLoadApprovalRequest
  | WorkspaceMsg.ServerTimerangeStats
  | WorkspaceMsg.ServerWorkspaceDashboard
  | WorkspaceMsg.ServerWorkspacesAutomationResult
  | SkillMsg.ServerSkillLinkStatus
  | SkillMsg.ServerSkillInstallResult
  | RobotMsg.ServerRobots
  | RobotMsg.ServerRobotTurns
  | RobotMsg.ServerMyImIdentity
  | RobotMsg.ServerImIdentityChallengeCreated
  | RobotMsg.ServerImIdentityBindings
  | RobotMsg.ServerImGroupWorkspaceScopes
  | RobotMsg.ServerAppRegistrationProgress
  | RobotMsg.ServerAppRegistrationResult
  | SessionMsg.ServerPong
