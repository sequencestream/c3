import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { mount } from '@vue/test-utils'
import WorkspaceSetting from './WorkspaceSetting.vue'
import { WORKSPACE_ROLE_AGENT_FIELDS } from '@ccc/shared/protocol'
import type {
  WorkspaceSetting as WorkspaceSettingType,
  SkillRepoConfig,
  VendorId,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  ModeToken,
  VendorModeCatalog,
  AgentConfig,
  WorkspaceInfo,
} from '@ccc/shared/protocol'

/** Stub vendorModes so the form can render each vendor's catalog options. */
const MOCK_VENDOR_MODES: Record<VendorId, VendorModeCatalog> = {
  claude: {
    vendor: 'claude',
    defaultToken: 'default',
    modes: [
      {
        token: 'default',
        labelCode: 'nav.mode.default.label',
        actionMode: 'build',
        toolGate: 'on-sensitive',
      },
      {
        token: 'plan',
        labelCode: 'nav.mode.plan.label',
        actionMode: 'plan',
        toolGate: 'on-sensitive',
      },
    ],
  },
  codex: {
    vendor: 'codex',
    defaultToken: 'auto',
    modes: [
      {
        token: 'read-only',
        labelCode: 'nav.mode.readOnly.label',
        actionMode: 'plan',
        toolGate: 'on-sensitive',
      },
      {
        token: 'auto',
        labelCode: 'nav.mode.auto.label',
        actionMode: 'build',
        toolGate: 'on-sensitive',
      },
      {
        token: 'full-access',
        labelCode: 'nav.mode.fullAccess.label',
        actionMode: 'build',
        toolGate: 'never-ask',
      },
    ],
  },
  cursor: {
    vendor: 'cursor',
    defaultToken: 'agent',
    modes: [
      {
        token: 'agent',
        labelCode: 'nav.mode.agent.label',
        actionMode: 'build',
        toolGate: 'on-sensitive',
      },
      {
        token: 'full-access',
        labelCode: 'nav.mode.fullAccess.label',
        actionMode: 'build',
        toolGate: 'never-ask',
      },
    ],
  },
  dsh: {
    vendor: 'dsh',
    defaultToken: 'default',
    modes: [
      {
        token: 'default',
        labelCode: 'nav.mode.default.label',
        actionMode: 'build',
        toolGate: 'on-sensitive',
      },
    ],
  },
}

/** The per-tab Save button after the Tab grouping refactor. Every tab panel is
 *  rendered (v-show), so a control and its tab's Save button are always in the
 *  DOM — a test can drive either without activating the tab first. */
const SAVE = {
  defaultMode: '[data-testid="project-config-save-defaultMode"]',
  gitSandbox: '[data-testid="project-config-save-gitSandbox"]',
  collab: '[data-testid="project-config-save-collab"]',
  skillRepos: '[data-testid="project-config-save-skillRepos"]',
  automation: '[data-testid="project-config-save-automation"]',
} as const

// `@vue/test-utils` `isVisible()` is unreliable for nested v-show in this env, but
// v-show writes `display: none` inline — read that directly to check tab visibility.
function panelHidden(w: ReturnType<typeof mount>, testid: string): boolean {
  return (w.find(`[data-testid="${testid}"]`).attributes('style') ?? '').includes('display: none')
}

/** Convenience: per-vendor config with the given claude token. */
function cfg(overrides?: Partial<WorkspaceSettingType>): WorkspaceSettingType {
  return {
    defaultMode: { claude: 'plan', codex: 'auto', cursor: 'agent', dsh: 'default' },
    devSkill: '/my-skill',
    maxRoundsPerStage: 14,
    maxSpeechChars: 400,
    consensus: { enabled: true, majority: true },
    ...overrides,
  }
}

/** Shorthand mount with the common prop set. */
function mountWs(config: WorkspaceSettingType | null, extra?: Record<string, unknown>) {
  return mount(WorkspaceSetting, {
    props: {
      open: true,
      workspaceSetting: config,
      detectedMainBranch: null,
      currentWorkspace: '/test',
      vendorModes: MOCK_VENDOR_MODES,
      ...extra,
    },
  })
}

describe('WorkspaceSetting.vue — per-vendor default mode', () => {
  it('renders a mode select for each vendor in correct order', () => {
    const w = mountWs(null)
    // 2 codex policy selects (sandbox + approval) + 1 claude + 1 cursor + 1 dsh
    // + 1 git-branch-mode select + 1 workspace default-agent select
    // + 7 workspace role-agent selects + 1 work-agent select = 15
    const selects = w.findAll('.mode-select')
    expect(selects).toHaveLength(15)
    // Claude, Cursor and DSH each have a single mode select; Codex uses dual-policy selects.
    expect(w.findAll('[data-testid="default-mode-claude"]').length).toBe(1)
    expect(w.findAll('[data-testid="default-mode-cursor"]').length).toBe(1)
    expect(w.findAll('[data-testid="default-mode-dsh"]').length).toBe(1)
    expect(w.findAll('[data-testid="default-mode-codex-sandbox"]').length).toBe(1)
    expect(w.findAll('[data-testid="default-mode-codex-approval"]').length).toBe(1)
  })

  it('seeds each vendor select from per-vendor project config', () => {
    const w = mountWs(cfg())
    expect((w.find('[data-testid="default-mode-claude"]').element as HTMLSelectElement).value).toBe(
      'plan',
    )
    // Codex uses dual-policy selects instead of a single mode select.
    expect(
      (w.find('[data-testid="default-mode-codex-sandbox"]').element as HTMLSelectElement).value,
    ).toBe('workspace-write')
    expect(
      (w.find('[data-testid="default-mode-codex-approval"]').element as HTMLSelectElement).value,
    ).toBe('on-request')
  })

  it('defaults each vendor to the catalog defaultToken when config omits defaultMode', () => {
    const w = mountWs({})
    // catalog defaultTokens: claude='default', codex='auto'
    expect((w.find('[data-testid="default-mode-claude"]').element as HTMLSelectElement).value).toBe(
      'default',
    )
    // Codex dual-policy defaults: workspace-write, on-request
    expect(
      (w.find('[data-testid="default-mode-codex-sandbox"]').element as HTMLSelectElement).value,
    ).toBe('workspace-write')
    expect(
      (w.find('[data-testid="default-mode-codex-approval"]').element as HTMLSelectElement).value,
    ).toBe('on-request')
  })

  it('renders vendor-specific mode options (not the full cross-vendor set)', () => {
    const w = mountWs(null)
    // claude menu: 'default', 'plan'
    const claudeOpts = w
      .find('[data-testid="default-mode-claude"]')
      .findAll('option')
      .map((o) => o.attributes('value'))
    expect(claudeOpts).toEqual(['default', 'plan'])

    // Codex uses dual-policy selects instead of a single mode select.
    const sandboxOpts = w
      .find('[data-testid="default-mode-codex-sandbox"]')
      .findAll('option')
      .map((o) => o.attributes('value'))
    expect(sandboxOpts).toEqual(['workspace-write', 'danger-full-access', 'read-only'])
    const approvalOpts = w
      .find('[data-testid="default-mode-codex-approval"]')
      .findAll('option')
      .map((o) => o.attributes('value'))
    expect(approvalOpts).toEqual(['on-request', 'on-failure', 'never'])
  })

  it('renders a row label for each config item', () => {
    const w = mountWs(null)
    // 默认 Agent + 7 个角色覆盖 + 4 vendor row-labels + devSkill + rounds + speechChars
    // + gitBranchMode + defaultMainBranch + default-visible SDD spec root
    // + fast-spec 两个阈值 + automation cap + 队列调度间隔 + 工作 Agent + 会话保存天数 = 24
    const labels = w.findAll('.project-config-row-label')
    expect(labels).toHaveLength(24)
    expect(labels[0].text()).toBeTruthy()
  })

  it('emits the entire per-vendor map on the default-mode tab save', async () => {
    const w = mountWs(cfg())
    await w.find(SAVE.defaultMode).trigger('click')
    const emitted = w.emitted('save') as [WorkspaceSettingType][]
    expect(emitted).toBeTruthy()
    const payload = emitted[0][0]
    expect(payload.defaultMode).toEqual({
      claude: 'plan',
      codex: {
        sandboxMode: 'workspace-write',
        approvalPolicy: 'on-request',
        explicitFullAccess: false,
      },
      cursor: 'agent',
      dsh: 'default',
    })
  })

  it('emits the edited per-vendor value on save after changing one vendor', async () => {
    const w = mountWs(cfg())
    await w.find('[data-testid="default-mode-claude"]').setValue('default')
    await w.find(SAVE.defaultMode).trigger('click')
    const emitted = w.emitted('save') as [WorkspaceSettingType][]
    const payload = emitted[0][0]
    expect((payload.defaultMode as Record<VendorId, unknown>).claude).toBe('default')
    expect((payload.defaultMode as Record<VendorId, unknown>).codex).toEqual({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'on-request',
      explicitFullAccess: false,
    })
  })

  it('rebuilds the Codex dual-policy object on the default-mode save', async () => {
    const w = mountWs(cfg())
    await w.find('[data-testid="default-mode-codex-sandbox"]').setValue('read-only')
    await w.find('[data-testid="default-mode-codex-approval"]').setValue('never')
    await w.find(SAVE.defaultMode).trigger('click')
    const payload = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    expect((payload.defaultMode as Record<VendorId, unknown>).codex).toEqual({
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
      // A non-full-access pick clears the marker.
      explicitFullAccess: false,
    })
  })
})

describe('WorkspaceSetting.vue — dev skill', () => {
  it('seeds the dev skill input from project config', () => {
    const w = mountWs(cfg())
    const inputs = w.findAll('.project-config-field')
    const skillInput = inputs.find((el) => (el.element as HTMLInputElement).type !== 'number')
    expect(skillInput?.exists()).toBe(true)
    expect((skillInput?.element as HTMLInputElement).value).toBe('/my-skill')
  })

  it('defaults dev skill to empty string when config omits it', () => {
    const w = mountWs({})
    const inputs = w.findAll('.project-config-field')
    const skillInput = inputs.find((el) => (el.element as HTMLInputElement).type !== 'number')
    expect((skillInput?.element as HTMLInputElement).value ?? '').toBe('')
  })
})

describe('WorkspaceSetting.vue — discussion rounds per stage', () => {
  it('seeds the rounds input from project config', () => {
    const w = mountWs(cfg())
    const inputs = w.findAll('.project-config-number')
    expect(inputs.length).toBeGreaterThanOrEqual(1)
    expect((inputs[0].element as HTMLInputElement).value).toBe('14')
  })

  it('defaults the rounds input when config omits the field', () => {
    const w = mountWs(cfg({ maxRoundsPerStage: undefined }))
    const inputs = w.findAll('.project-config-number')
    expect((inputs[0].element as HTMLInputElement).value).toBe('12')
  })

  it('emits the edited rounds value on the collaboration tab save', async () => {
    const w = mountWs(cfg())
    const inputs = w.findAll('.project-config-number')
    await inputs[0].setValue(20)
    await w.find(SAVE.collab).trigger('click')
    const emitted = w.emitted('save') as [WorkspaceSettingType][]
    expect(emitted).toBeTruthy()
    expect(emitted[0][0].maxRoundsPerStage).toBe(20)
  })
})

describe('WorkspaceSetting.vue — discussion speech character limit', () => {
  it('seeds the speech-chars input from project config', () => {
    const w = mountWs(cfg())
    const inputs = w.findAll('.project-config-number')
    expect(inputs.length).toBeGreaterThanOrEqual(2)
    expect((inputs[1].element as HTMLInputElement).value).toBe('400')
  })

  it('defaults the speech-chars input when config omits the field', () => {
    const w = mountWs(cfg({ maxSpeechChars: undefined }))
    const inputs = w.findAll('.project-config-number')
    expect((inputs[1].element as HTMLInputElement).value).toBe('300')
  })

  it('emits the edited speech-chars value on the collaboration tab save', async () => {
    const w = mountWs(cfg())
    const inputs = w.findAll('.project-config-number')
    await inputs[1].setValue(600)
    await w.find(SAVE.collab).trigger('click')
    const emitted = w.emitted('save') as [WorkspaceSettingType][]
    expect(emitted).toBeTruthy()
    expect(emitted[0][0].maxSpeechChars).toBe(600)
  })
})

describe('WorkspaceSetting.vue — consensus majority toggle', () => {
  it('seeds the majority checkbox from project config', () => {
    const w = mountWs(cfg())
    const box = w.find('[data-testid="project-config-consensus-majority"]')
    expect(box.exists()).toBe(true)
    expect((box.element as HTMLInputElement).checked).toBe(true)
  })

  it('defaults the majority checkbox to false when config omits it', () => {
    const w = mountWs({ consensus: { enabled: true } })
    expect(
      (w.find('[data-testid="project-config-consensus-majority"]').element as HTMLInputElement)
        .checked,
    ).toBe(false)
  })

  it('emits the toggled majority value on the collaboration tab save', async () => {
    const w = mountWs(cfg())
    await w.find('[data-testid="project-config-consensus-majority"]').setValue(false)
    await w.find(SAVE.collab).trigger('click')
    const emitted = w.emitted('save') as [WorkspaceSettingType][]
    expect(emitted[0][0].consensus?.majority).toBe(false)
  })
})

describe('WorkspaceSetting.vue — consensus custom voters', () => {
  const VOTER_AGENTS: AgentConfig[] = [
    {
      id: 'v1',
      vendor: 'claude',
      configMode: 'custom',
      displayName: 'Voter One',
      enabled: true,
      config: { baseUrl: '', apiKey: '', model: '' },
    },
    {
      id: 'v2',
      vendor: 'claude',
      configMode: 'custom',
      displayName: 'Voter Two',
      enabled: true,
      config: { baseUrl: '', apiKey: '', model: '' },
    },
  ]

  it('defaults the mode radio to "all" when config omits it', () => {
    const w = mountWs(cfg(), { agents: VOTER_AGENTS })
    const all = w.find('[data-testid="project-config-consensus-mode-all"]')
    expect((all.element as HTMLInputElement).checked).toBe(true)
    // No agent checklist while in "all" mode.
    expect(w.find('[data-testid="project-config-consensus-agent-v1"]').exists()).toBe(false)
  })

  it('shows the agent checklist in custom mode and emits the picked agentIds on save', async () => {
    const w = mountWs(cfg({ consensus: { enabled: true, mode: 'custom', agentIds: [] } }), {
      agents: VOTER_AGENTS,
    })
    expect(
      (w.find('[data-testid="project-config-consensus-mode-custom"]').element as HTMLInputElement)
        .checked,
    ).toBe(true)
    // Pick v2 only.
    await w.find('[data-testid="project-config-consensus-agent-v2"]').setValue(true)
    await w.find(SAVE.collab).trigger('click')
    const emitted = w.emitted('save') as [WorkspaceSettingType][]
    expect(emitted[0][0].consensus?.mode).toBe('custom')
    expect(emitted[0][0].consensus?.agentIds).toEqual(['v2'])
  })

  it('seeds the custom agentIds from config', () => {
    const w = mountWs(cfg({ consensus: { enabled: true, mode: 'custom', agentIds: ['v1'] } }), {
      agents: VOTER_AGENTS,
    })
    expect(
      (w.find('[data-testid="project-config-consensus-agent-v1"]').element as HTMLInputElement)
        .checked,
    ).toBe(true)
    expect(
      (w.find('[data-testid="project-config-consensus-agent-v2"]').element as HTMLInputElement)
        .checked,
    ).toBe(false)
  })

  // Consensus voting is vendor-neutral: the voter roster is every enabled agent,
  // never a per-vendor allowlist, so a cursor agent votes like any other.
  it('offers a cursor agent as a custom consensus voter and saves it', async () => {
    const cursorVoter: AgentConfig = {
      id: 'v-cursor',
      vendor: 'cursor',
      configMode: 'system',
      displayName: 'Cursor Voter',
      enabled: true,
      config: { apiKey: '', model: '' },
    }
    const w = mountWs(cfg({ consensus: { enabled: true, mode: 'custom', agentIds: [] } }), {
      agents: [...VOTER_AGENTS, cursorVoter],
    })
    const box = w.find('[data-testid="project-config-consensus-agent-v-cursor"]')
    expect(box.exists()).toBe(true)
    await box.setValue(true)
    await w.find(SAVE.collab).trigger('click')
    const emitted = w.emitted('save') as [WorkspaceSettingType][]
    expect(emitted[0][0].consensus?.agentIds).toEqual(['v-cursor'])
  })
})

describe('WorkspaceSetting.vue — external skill repos (ADR-0016/0017)', () => {
  const configWithSkillRepos: WorkspaceSettingType = {
    ...cfg(),
    skillRepos: [
      {
        id: 'my-skills',
        repo: 'https://github.com/owner/repo',
        ref: 'main',
        subpath: 'skills/my-skill',
      },
      {
        id: 'more-skills',
        repo: 'https://github.com/owner/more',
        ref: 'v1.0',
      },
    ] as SkillRepoConfig[],
  }

  it('renders a row per skill repo when projectConfig carries skillRepos', () => {
    const w = mountWs(configWithSkillRepos)
    const rows = w.findAll('[data-testid="skill-repo-row"]')
    expect(rows).toHaveLength(2)
  })

  it('shows an empty hint when skillRepos is empty', () => {
    const w = mountWs(cfg())
    expect(w.text()).toContain('No external skill repositories configured.')
  })

  it('adds a new row on + Add skill repo', async () => {
    const w = mountWs(cfg())
    await w.find('[data-testid="project-config-add-skill-repo"]').trigger('click')
    const rows = w.findAll('[data-testid="skill-repo-row"]')
    expect(rows).toHaveLength(1)
  })

  it('removes a row on click', async () => {
    const w = mountWs(configWithSkillRepos)
    const removes = w.findAll('[data-testid="skill-repo-remove"]')
    expect(removes).toHaveLength(2)
    await removes[0].trigger('click')
    expect(w.findAll('[data-testid="skill-repo-row"]')).toHaveLength(1)
  })

  it('shows ref required error when ref is empty', () => {
    const w = mountWs({
      ...cfg(),
      skillRepos: [
        {
          id: 's',
          repo: '',
          ref: '',
        } as SkillRepoConfig,
      ],
    })
    const errors = w.findAll('[data-testid="skill-repo-ref-error"]')
    expect(errors.length).toBeGreaterThan(0)
    expect(errors[0].text()).toBeTruthy()
  })

  it('renders only id/repo/ref/subpath fields (no vendor/trust/pin controls)', () => {
    const w = mountWs(configWithSkillRepos)
    expect(w.find('[data-testid="skill-repo-vendor"]').exists()).toBe(false)
    expect(w.find('[data-testid="skill-repo-trust"]').exists()).toBe(false)
    expect(w.find('[data-testid="skill-repo-pin-commit"]').exists()).toBe(false)
  })

  it('carries the edited skillRepos into the skill-repos tab Save payload', async () => {
    const w = mountWs(configWithSkillRepos)
    const inputs = w.findAll('[data-testid="skill-repo-ref"]')
    await inputs[0].setValue('develop')
    await w.find(SAVE.skillRepos).trigger('click')
    const emitted = w.emitted('save') as [WorkspaceSettingType][]
    expect(emitted[0][0].skillRepos?.[0]?.ref).toBe('develop')
  })

  it('emits queryLinkStatus when the panel opens', () => {
    const w = mountWs(configWithSkillRepos)
    expect((w.emitted('queryLinkStatus') ?? []).length).toBeGreaterThanOrEqual(1)
  })

  it('renders linked vs not-linked per row from linkStatuses (both dirs required)', () => {
    const w = mountWs(configWithSkillRepos, {
      // row 0 fully linked; row 1 only one dir → counts as not linked
      linkStatuses: [
        { id: 'my-skills', claudeSkills: true, agentsSkills: true },
        { id: 'more-skills', claudeSkills: true, agentsSkills: false },
      ],
    })
    const statuses = w.findAll('[data-testid="skill-repo-status"]')
    expect(statuses).toHaveLength(2)
    expect(statuses[0].text()).toBe('Linked')
    expect(statuses[0].attributes('data-linked')).toBe('true')
    expect(statuses[1].text()).toBe('Not linked')
    expect(statuses[1].attributes('data-linked')).toBe('false')
  })

  it('shows not-linked for a row absent from linkStatuses', () => {
    const w = mountWs(configWithSkillRepos, { linkStatuses: [] })
    const statuses = w.findAll('[data-testid="skill-repo-status"]')
    expect(statuses[0].attributes('data-linked')).toBe('false')
  })

  it('emits installSkill with the row id on Install click', async () => {
    const w = mountWs(configWithSkillRepos)
    const buttons = w.findAll('[data-testid="skill-repo-install"]')
    expect(buttons).toHaveLength(2)
    await buttons[0].trigger('click')
    const emitted = w.emitted('installSkill') as [string][]
    expect(emitted).toBeTruthy()
    expect(emitted[0][0]).toBe('my-skills')
  })

  it('disables Install when ref is missing or repo is empty', () => {
    const w = mountWs({
      ...cfg(),
      skillRepos: [{ id: 's', repo: '', ref: '' } as SkillRepoConfig],
    })
    const btn = w.find('[data-testid="skill-repo-install"]')
    expect(btn.attributes('disabled')).toBeDefined()
  })

  it('shows a busy label and disables Install while installing', () => {
    const w = mountWs(configWithSkillRepos, { installingSkillIds: ['my-skills'] })
    const buttons = w.findAll('[data-testid="skill-repo-install"]')
    expect(buttons[0].text()).toBe('Installing…')
    expect(buttons[0].attributes('disabled')).toBeDefined()
    // the other row is not installing → enabled, default label
    expect(buttons[1].text()).toBe('Install')
    expect(buttons[1].attributes('disabled')).toBeUndefined()
  })

  it('an install/link-status pushback never reseeds or clears skill-repo drafts', async () => {
    const w = mountWs(configWithSkillRepos)
    // Dirty the skill-repos tab by adding a row.
    await w.find('[data-testid="project-config-add-skill-repo"]').trigger('click')
    expect(w.findAll('[data-testid="skill-repo-row"]')).toHaveLength(3)
    // Install/link status arrive via dedicated props, not workspace_setting — they
    // must not touch the skill-repos draft.
    await w.setProps({
      installingSkillIds: ['my-skills'],
      linkStatuses: [{ id: 'my-skills', claudeSkills: true, agentsSkills: true }],
    })
    expect(w.findAll('[data-testid="skill-repo-row"]')).toHaveLength(3)
    expect(w.find('[data-testid="project-config-tab-dirty-skillRepos"]').exists()).toBe(true)
  })
})

describe('WorkspaceSetting.vue — git branch mode + default main branch', () => {
  it('defaults to worktree with an empty branch when config is null', () => {
    const w = mountWs(null)
    expect((w.find('[data-testid="git-branch-mode"]').element as HTMLSelectElement).value).toBe(
      'worktree',
    )
    expect((w.find('[data-testid="default-main-branch"]').element as HTMLInputElement).value).toBe(
      '',
    )
  })

  it('pre-fills the branch from detectedMainBranch when config has none', () => {
    const w = mountWs(cfg(), { detectedMainBranch: 'main' })
    expect((w.find('[data-testid="default-main-branch"]').element as HTMLInputElement).value).toBe(
      'main',
    )
  })

  it('a saved branch value wins over the detected one', () => {
    const w = mountWs(cfg({ gitBranchMode: 'worktree', defaultMainBranch: 'develop' }), {
      detectedMainBranch: 'main',
    })
    expect((w.find('[data-testid="git-branch-mode"]').element as HTMLSelectElement).value).toBe(
      'worktree',
    )
    expect((w.find('[data-testid="default-main-branch"]').element as HTMLInputElement).value).toBe(
      'develop',
    )
  })

  it('uses new defaults for a partial config and preserves an explicit current branch', () => {
    const partial = mountWs(cfg({ devSkill: '/develop' }))
    expect(
      (partial.find('[data-testid="git-branch-mode"]').element as HTMLSelectElement).value,
    ).toBe('worktree')

    const explicit = mountWs(cfg({ gitBranchMode: 'current-branch' }))
    expect(
      (explicit.find('[data-testid="git-branch-mode"]').element as HTMLSelectElement).value,
    ).toBe('current-branch')
  })

  it('emits the edited git branch mode + branch on the git-sandbox tab save', async () => {
    const w = mountWs(cfg())
    await w.find('[data-testid="git-branch-mode"]').setValue('worktree')
    await w.find('[data-testid="default-main-branch"]').setValue('release')
    await w.find(SAVE.gitSandbox).trigger('click')
    const emitted = w.emitted('save') as [WorkspaceSettingType][]
    const payload = emitted[0][0]
    expect(payload.gitBranchMode).toBe('worktree')
    expect(payload.defaultMainBranch).toBe('release')
  })

  it('emits an undefined branch when the input is blank', async () => {
    const w = mountWs(cfg({ gitBranchMode: 'worktree', defaultMainBranch: '   ' }))
    await w.find(SAVE.gitSandbox).trigger('click')
    const emitted = w.emitted('save') as [WorkspaceSettingType][]
    expect(emitted[0][0].defaultMainBranch).toBeUndefined()
  })
})

describe('WorkspaceSetting.vue — spec-driven development (SDD)', () => {
  it('enables SDD and shows the spec root by default', () => {
    const w = mountWs(null, { resolvedSpecRoot: '/home/u/.c3/specs/test' })
    expect((w.find('[data-testid="sdd-enabled"]').element as HTMLInputElement).checked).toBe(true)
    expect(w.find('[data-testid="sdd-spec-root"]').exists()).toBe(true)
  })

  it('preserves explicit SDD disablement', () => {
    const w = mountWs(cfg({ sddEnabled: false }), { resolvedSpecRoot: '/home/u/.c3/specs/test' })
    expect((w.find('[data-testid="sdd-enabled"]').element as HTMLInputElement).checked).toBe(false)
    expect(w.find('[data-testid="sdd-spec-root"]').exists()).toBe(false)
  })

  it('displays the resolved spec root and it is NOT an editable input (REQ-3)', () => {
    const w = mountWs(cfg({ sddEnabled: true }), { resolvedSpecRoot: '/home/u/.c3/specs/test' })
    const display = w.find('[data-testid="sdd-spec-root"]')
    expect(display.exists()).toBe(true)
    expect(display.text()).toBe('/home/u/.c3/specs/test')
    // Read-only: a <code> display, never an <input> the user can edit/submit.
    expect(display.element.tagName).toBe('CODE')
  })

  it('emits the toggled SDD config on the collaboration tab save with NO spec directory value (REQ-3)', async () => {
    const w = mountWs(cfg(), { resolvedSpecRoot: '/home/u/.c3/specs/test' })
    await w.find('[data-testid="sdd-enabled"]').setValue(true)
    await w.find(SAVE.collab).trigger('click')
    const payload = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    expect(payload.sddEnabled).toBe(true)
    // The save payload carries no spec directory — the path is fixed/centralized.
    expect((payload as Record<string, unknown>).specPath).toBeUndefined()
  })
})

describe('WorkspaceSetting.vue — machine spec approval opt-in', () => {
  const BOX = '[data-testid="spec-machine-approval-enabled"]'

  it('defaults the toggle to unchecked when the field is absent (opt-in)', () => {
    const w = mountWs(cfg({ sddEnabled: true, specReviewRequired: true }))
    expect((w.find(BOX).element as HTMLInputElement).checked).toBe(false)
  })

  it('seeds the toggle checked from a persisted true', () => {
    const w = mountWs(
      cfg({ sddEnabled: true, specReviewRequired: true, specMachineApprovalEnabled: true }),
    )
    expect((w.find(BOX).element as HTMLInputElement).checked).toBe(true)
  })

  it('carries an explicit true into the collab save payload after checking', async () => {
    const w = mountWs(cfg({ sddEnabled: true, specReviewRequired: true }))
    await w.find(BOX).setValue(true)
    await w.find(SAVE.collab).trigger('click')
    const payload = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    expect(payload.specMachineApprovalEnabled).toBe(true)
  })

  it('stays checked after the server echoes the normalized true back', async () => {
    const w = mountWs(cfg({ sddEnabled: true, specReviewRequired: true }))
    await w.find(BOX).setValue(true)
    await w.find(SAVE.collab).trigger('click')
    // Server echo: the normalized config now carries the opt-in true.
    await w.setProps({
      workspaceSetting: cfg({
        sddEnabled: true,
        specReviewRequired: true,
        specMachineApprovalEnabled: true,
      }),
    })
    expect((w.find(BOX).element as HTMLInputElement).checked).toBe(true)
  })

  it('a save echo without detectedMainBranch does not reset the just-saved toggle', async () => {
    // The load reply carries detectedMainBranch; the save reply does NOT (known
    // asymmetry). The branch-probe prop flipping to null must not disturb the
    // machine-approval checkbox the user just saved on.
    const w = mountWs(cfg({ sddEnabled: true, specReviewRequired: true }), {
      detectedMainBranch: 'main',
    })
    await w.find(BOX).setValue(true)
    await w.find(SAVE.collab).trigger('click')
    await w.setProps({
      workspaceSetting: cfg({
        sddEnabled: true,
        specReviewRequired: true,
        specMachineApprovalEnabled: true,
      }),
      detectedMainBranch: null,
    })
    expect((w.find(BOX).element as HTMLInputElement).checked).toBe(true)
  })

  it('reopening the panel re-seeds the toggle from the persisted true', async () => {
    const w = mountWs(cfg({ sddEnabled: true, specReviewRequired: true }))
    await w.find(BOX).setValue(true)
    await w.find(SAVE.collab).trigger('click')
    await w.setProps({
      workspaceSetting: cfg({
        sddEnabled: true,
        specReviewRequired: true,
        specMachineApprovalEnabled: true,
      }),
    })
    // Close and reopen: the whole draft is re-seeded from the server snapshot.
    await w.setProps({ open: false })
    await w.setProps({ open: true })
    expect((w.find(BOX).element as HTMLInputElement).checked).toBe(true)
  })
})

describe('WorkspaceSetting.vue — fast-spec thresholds', () => {
  const FILES = '[data-testid="fast-spec-max-files"]'
  const LINES = '[data-testid="fast-spec-max-lines"]'

  it('defaults to 3 files / 50 lines when the fields are absent', () => {
    const w = mountWs(cfg({ sddEnabled: true }))
    expect((w.find(FILES).element as HTMLInputElement).value).toBe('3')
    expect((w.find(LINES).element as HTMLInputElement).value).toBe('50')
  })

  it('seeds from persisted values', () => {
    const w = mountWs(cfg({ sddEnabled: true, fastSpecMaxFiles: 5, fastSpecMaxLines: 120 }))
    expect((w.find(FILES).element as HTMLInputElement).value).toBe('5')
    expect((w.find(LINES).element as HTMLInputElement).value).toBe('120')
  })

  it('hides the thresholds when SDD is off', () => {
    const w = mountWs(cfg({ sddEnabled: false }))
    expect(w.find(FILES).exists()).toBe(false)
    expect(w.find(LINES).exists()).toBe(false)
  })

  it('carries edited thresholds into the collab save payload', async () => {
    const w = mountWs(cfg({ sddEnabled: true }))
    await w.find(FILES).setValue(7)
    await w.find(LINES).setValue(200)
    await w.find(SAVE.collab).trigger('click')
    const payload = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    expect(payload.fastSpecMaxFiles).toBe(7)
    expect(payload.fastSpecMaxLines).toBe(200)
  })
})

describe('WorkspaceSetting.vue — arapuca sandbox (both branch modes) + extraMounts + sessionKinds', () => {
  function mountSandbox(
    overrides?: Partial<WorkspaceSettingType>,
    extra?: Record<string, unknown>,
  ) {
    return mountWs(cfg(overrides), extra)
  }

  // The workspace-derivable built-in allow set the server sends for display.
  const SYS_MOUNTS = [
    { key: 'workspaceRoot', path: '/test', readonly: true },
    { key: 'specs', path: '/home/u/.c3/specs/test', readonly: false },
  ]

  it('shows the sandbox section under current-branch', () => {
    const w = mountSandbox({ gitBranchMode: 'current-branch' })
    expect(w.find('[data-testid="project-config-sandbox"]').exists()).toBe(true)
  })

  it('shows the sandbox section under worktree', () => {
    const w = mountSandbox({ gitBranchMode: 'worktree' })
    expect(w.find('[data-testid="project-config-sandbox"]').exists()).toBe(true)
  })

  it('keeps the section visible when switching worktree → current-branch', async () => {
    const w = mountSandbox({ gitBranchMode: 'worktree' })
    expect(w.find('[data-testid="project-config-sandbox"]').exists()).toBe(true)
    await w.find('[data-testid="git-branch-mode"]').setValue('current-branch')
    expect(w.find('[data-testid="project-config-sandbox"]').exists()).toBe(true)
  })

  it('shows the execution-root embedded row as read-write under current-branch (no ro workspace-root row)', () => {
    const w = mountSandbox(
      { gitBranchMode: 'current-branch', sandbox: { enabled: true } },
      { sysExtraMounts: SYS_MOUNTS },
    )
    // Current-branch: the source workspace is the read-write execution root; the
    // ro project-directory row is replaced by the rw execution-root row.
    expect(w.find('[data-testid="project-config-sandbox-embedded-executionRoot"]').exists()).toBe(
      true,
    )
    expect(w.find('[data-testid="project-config-sandbox-embedded-workspaceRoot"]').exists()).toBe(
      false,
    )
    expect(w.find('[data-testid="project-config-sandbox-embedded-worktree"]').exists()).toBe(false)
  })

  it('shows the worktree embedded row (rw) + workspace-root row (ro) under worktree', () => {
    const w = mountSandbox(
      { gitBranchMode: 'worktree', sandbox: { enabled: true } },
      { sysExtraMounts: SYS_MOUNTS },
    )
    expect(w.find('[data-testid="project-config-sandbox-embedded-worktree"]').exists()).toBe(true)
    expect(w.find('[data-testid="project-config-sandbox-embedded-workspaceRoot"]').exists()).toBe(
      true,
    )
    expect(w.find('[data-testid="project-config-sandbox-embedded-executionRoot"]').exists()).toBe(
      false,
    )
  })

  it('shows the extraMounts + sessionKinds editors only when enabled', async () => {
    const w = mountSandbox({ gitBranchMode: 'worktree', sandbox: { enabled: false } })
    expect(w.find('[data-testid="project-config-sandbox-mount-add"]').exists()).toBe(false)
    await w.find('[data-testid="project-config-sandbox-enabled"]').setValue(true)
    expect(w.find('[data-testid="project-config-sandbox-mount-add"]').exists()).toBe(true)
    expect(w.find('[data-testid="project-config-sandbox-kinds"]').exists()).toBe(true)
    // 'work' is selected by default.
    const workBox = w.find('[data-testid="project-config-sandbox-kind-work"]')
      .element as HTMLInputElement
    expect(workBox.checked).toBe(true)
  })

  it('writes an added extra mount (default read-only) into the saved sandbox config', async () => {
    const w = mountSandbox({ gitBranchMode: 'worktree', sandbox: { enabled: true } })
    await w.find('[data-testid="project-config-sandbox-mount-add"]').trigger('click')
    await w.find('[data-testid="project-config-sandbox-mount-path-0"]').setValue('/opt/cache')
    await w.find(SAVE.gitSandbox).trigger('click')
    const payload = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    expect(payload.sandbox?.enabled).toBe(true)
    expect(payload.sandbox?.extraMounts).toEqual([{ path: '/opt/cache' }])
  })

  it('round-trips a read-write extra mount seeded from config', async () => {
    const w = mountSandbox({
      gitBranchMode: 'worktree',
      sandbox: { enabled: true, extraMounts: [{ path: '/opt/rw', readonly: false }] },
    })
    // The rw mode select reflects the seeded value.
    const modeSelect = w.find('[data-testid="project-config-sandbox-mount-mode-0"]')
      .element as HTMLSelectElement
    expect(modeSelect.value).toBe('false')
    await w.find(SAVE.gitSandbox).trigger('click')
    const payload = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    expect(payload.sandbox?.extraMounts).toEqual([{ path: '/opt/rw', readonly: false }])
  })

  it('emits sandboxSessionKinds only when it differs from the default [work]', async () => {
    const w = mountSandbox({ gitBranchMode: 'worktree', sandbox: { enabled: true } })
    await w.find('[data-testid="project-config-sandbox-kind-intent"]').trigger('change')
    await w.find(SAVE.gitSandbox).trigger('click')
    const payload = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    expect(payload.sandbox?.sandboxSessionKinds).toEqual(['work', 'intent'])
  })

  it('offers no session-retention control — cleanup is a system-wide setting now', () => {
    const w = mountSandbox({ gitBranchMode: 'worktree', sandbox: { enabled: true } })
    expect(w.find('[data-testid="project-config-sandbox-retention"]').exists()).toBe(false)
  })

  it('preserves the enabled sandbox in the save payload when switching to current-branch', async () => {
    // Sandbox is branch-independent: switching worktree → current-branch must NOT
    // silently drop the saved sandbox config.
    const w = mountSandbox({
      gitBranchMode: 'worktree',
      sandbox: { enabled: true, extraMounts: [{ path: '/opt/cache' }] },
    })
    await w.find('[data-testid="git-branch-mode"]').setValue('current-branch')
    await w.find(SAVE.gitSandbox).trigger('click')
    const payload = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    expect(payload.gitBranchMode).toBe('current-branch')
    expect(payload.sandbox).toEqual({ enabled: true, extraMounts: [{ path: '/opt/cache' }] })
  })

  it('emits an enabled sandbox saved directly under current-branch', async () => {
    const w = mountSandbox({ gitBranchMode: 'current-branch', sandbox: { enabled: true } })
    await w.find(SAVE.gitSandbox).trigger('click')
    const payload = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    expect(payload.sandbox?.enabled).toBe(true)
  })
})

describe('WorkspaceSetting.vue — Tab grouping', () => {
  it('renders ten tabs including session retention', () => {
    const w = mountWs(cfg())
    const labels = w
      .findAll('[data-testid="project-config-tabs"] .project-config-tab span')
      .map((s) => s.text())
    const tabButtons = w.findAll('[data-testid^="project-config-tab-btn-"]')
    expect(tabButtons).toHaveLength(10)
    expect(labels.slice(0, 10)).toEqual([
      'Default Agent',
      'Default mode',
      'Git & Sandbox',
      'Collaboration',
      'Skill repos',
      'Automation',
      'Sessions',
      'Local observation',
      'Access',
      'Memories',
    ])
  })

  it('assigns every config block to exactly one tab panel', () => {
    const w = mountWs(cfg(), { resolvedSpecRoot: '/home/u/.c3/specs/test' })
    // Marker testids that uniquely identify each config block, and the panel each
    // must live under. Each appears exactly once (no duplication) and under its tab.
    const membership: Record<string, string> = {
      'workspace-default-agent-select': 'project-config-tab-defaultAgent',
      'default-mode-claude': 'project-config-tab-defaultMode',
      'default-mode-codex-sandbox': 'project-config-tab-defaultMode',
      'git-branch-mode': 'project-config-tab-gitSandbox',
      'default-main-branch': 'project-config-tab-gitSandbox',
      'project-config-consensus-majority': 'project-config-tab-collab',
      'sdd-enabled': 'project-config-tab-collab',
      'project-config-add-skill-repo': 'project-config-tab-skillRepos',
    }
    for (const [block, panel] of Object.entries(membership)) {
      expect(w.findAll(`[data-testid="${block}"]`)).toHaveLength(1)
      expect(w.find(`[data-testid="${panel}"] [data-testid="${block}"]`).exists()).toBe(true)
    }
  })

  it('renders all seven role override selects, each leading with the inherit option', () => {
    const w = mountWs(cfg(), {
      agents: [
        {
          id: 'a1',
          vendor: 'claude',
          configMode: 'custom',
          displayName: 'Agent One',
          enabled: true,
          config: { baseUrl: '', apiKey: '', model: '' },
        },
      ],
      resolvedSpecRoot: '/home/u/.c3/specs/test',
    })
    const panel = w.find('[data-testid="project-config-tab-defaultAgent"]')
    for (const field of WORKSPACE_ROLE_AGENT_FIELDS) {
      const select = panel.find(`[data-testid="workspace-role-agent-select-${field}"]`)
      expect(select.exists()).toBe(true)
      const options = select.findAll('option')
      expect(options).toHaveLength(2) // inherit + a1
      expect(options[0].attributes('value')).toBe('') // 居首的「继承」
    }
  })

  it('seeds a committed role override and saves an edited one (inherit stays blank)', async () => {
    const agents = [
      {
        id: 'a1',
        vendor: 'claude',
        configMode: 'custom',
        displayName: 'Agent One',
        enabled: true,
        config: { baseUrl: '', apiKey: '', model: '' },
      },
      {
        id: 'a2',
        vendor: 'claude',
        configMode: 'custom',
        displayName: 'Agent Two',
        enabled: true,
        config: { baseUrl: '', apiKey: '', model: '' },
      },
    ]
    const w = mountWs(cfg({ toolAgentId: 'a1', intentAgentId: '   ' }), {
      agents,
      resolvedSpecRoot: '/home/u/.c3/specs/test',
    })
    // Committed toolAgentId 'a1' seeds the select; blank intentAgentId stays inherit.
    const tool = w.find('[data-testid="workspace-role-agent-select-toolAgentId"]')
      .element as HTMLSelectElement
    expect(tool.value).toBe('a1')
    const intent = w.find('[data-testid="workspace-role-agent-select-intentAgentId"]')
      .element as HTMLSelectElement
    expect(intent.value).toBe('')

    // Edit the tool role and save; the inherit role emits '' so the server drops the key.
    await w.find('[data-testid="workspace-role-agent-select-toolAgentId"]').setValue('a2')
    await w.find('[data-testid="project-config-save-defaultAgent"]').trigger('click')
    const payload = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    expect(payload.toolAgentId).toBe('a2')
    expect(payload.intentAgentId).toBe('')
  })

  it('saving "inherit" for a role emits an empty string so the server drops the override', async () => {
    const w = mountWs(cfg({ specAgentId: 'a1' }), {
      agents: [
        {
          id: 'a1',
          vendor: 'claude',
          configMode: 'custom',
          displayName: 'Agent One',
          enabled: true,
          config: { baseUrl: '', apiKey: '', model: '' },
        },
      ],
      resolvedSpecRoot: '/home/u/.c3/specs/test',
    })
    const spec = w.find('[data-testid="workspace-role-agent-select-specAgentId"]')
    expect((spec.element as HTMLSelectElement).value).toBe('a1')
    await spec.setValue('') // 回到「继承系统默认」
    await w.find('[data-testid="project-config-save-defaultAgent"]').trigger('click')
    const payload = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    expect(payload.specAgentId).toBe('')
  })

  it('defaults to the default-mode tab and switches to a clean tab without confirmation', async () => {
    const w = mountWs(cfg())
    expect(panelHidden(w, 'project-config-tab-defaultMode')).toBe(false)
    expect(panelHidden(w, 'project-config-tab-collab')).toBe(true)
    await w.find('[data-testid="project-config-tab-btn-collab"]').trigger('click')
    // No dirty edits ⇒ immediate switch, no confirm dialog.
    expect(w.find('[data-testid="confirm-overlay"]').exists()).toBe(false)
    expect(panelHidden(w, 'project-config-tab-collab')).toBe(false)
    expect(panelHidden(w, 'project-config-tab-defaultMode')).toBe(true)
  })

  it('the sandbox section + SDD read-only spec root live inside their tabs', async () => {
    const w = mountWs(
      cfg({
        gitBranchMode: 'worktree',
        sddEnabled: true,
        sandbox: { enabled: true },
      }),
      {
        resolvedSpecRoot: '/home/u/.c3/specs/test',
      },
    )
    // Sandbox visible inside the git-sandbox panel.
    expect(
      w
        .find(
          '[data-testid="project-config-tab-gitSandbox"] [data-testid="project-config-sandbox"]',
        )
        .exists(),
    ).toBe(true)
    // SDD spec root is a read-only <code> inside the collaboration panel.
    const specRoot = w.find(
      '[data-testid="project-config-tab-collab"] [data-testid="sdd-spec-root"]',
    )
    expect(specRoot.exists()).toBe(true)
    expect(specRoot.element.tagName).toBe('CODE')
  })

  it('the tab bar scrolls horizontally so all tabs stay reachable on mobile', () => {
    const vue = readFileSync(
      resolve(process.cwd(), 'web/src/pages/workspacesetting/WorkspaceSetting.vue'),
      'utf8',
    )
    expect(vue).toMatch(/\.project-config-tabs \{[^}]*overflow-x:\s*auto;/)
  })
})

describe('WorkspaceSetting.vue — per-tab dirty state', () => {
  it('starts clean on every tab (detected-branch prefill matches its baseline)', () => {
    const w = mountWs(cfg(), { detectedMainBranch: 'main' })
    for (const tab of ['defaultMode', 'gitSandbox', 'collab', 'skillRepos']) {
      expect(w.find(`[data-testid="project-config-tab-dirty-${tab}"]`).exists()).toBe(false)
    }
  })

  it('marks only the edited tab dirty, and clears it after that tab saves + echoes', async () => {
    const w = mountWs(cfg())
    // Edit a collaboration field.
    const inputs = w.findAll('.project-config-number')
    await inputs[0].setValue(20)
    expect(w.find('[data-testid="project-config-tab-dirty-collab"]').exists()).toBe(true)
    // Other tabs stay clean.
    expect(w.find('[data-testid="project-config-tab-dirty-defaultMode"]').exists()).toBe(false)
    expect(w.find('[data-testid="project-config-tab-dirty-gitSandbox"]').exists()).toBe(false)
    // Save collaboration, then simulate the server echo (workspace_setting pushback).
    await w.find(SAVE.collab).trigger('click')
    await w.setProps({ workspaceSetting: cfg({ maxRoundsPerStage: 20 }) })
    expect(w.find('[data-testid="project-config-tab-dirty-collab"]').exists()).toBe(false)
  })

  it('detects structural edits (adding a skill repo) as dirty', async () => {
    const w = mountWs(cfg())
    expect(w.find('[data-testid="project-config-tab-dirty-skillRepos"]').exists()).toBe(false)
    await w.find('[data-testid="project-config-add-skill-repo"]').trigger('click')
    expect(w.find('[data-testid="project-config-tab-dirty-skillRepos"]').exists()).toBe(true)
  })

  it('detects a sandbox enable toggle (git-sandbox) as dirty', async () => {
    const w = mountWs(cfg({ gitBranchMode: 'worktree' }))
    expect(w.find('[data-testid="project-config-tab-dirty-gitSandbox"]').exists()).toBe(false)
    await w.find('[data-testid="project-config-sandbox-enabled"]').setValue(true)
    expect(w.find('[data-testid="project-config-tab-dirty-gitSandbox"]').exists()).toBe(true)
  })
})

describe('WorkspaceSetting.vue — independent per-tab save', () => {
  it('saving one tab emits only that tab’s new values; other tabs use the committed value', async () => {
    const w = mountWs(cfg({ forge: 'gitlab' }))
    // Edit BOTH the default-mode tab (claude) and the collaboration tab (rounds).
    await w.find('[data-testid="default-mode-claude"]').setValue('default')
    const inputs = w.findAll('.project-config-number')
    await inputs[0].setValue(20)
    // Save only the default-mode tab.
    await w.find(SAVE.defaultMode).trigger('click')
    const saved = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    // default-mode's new value is present…
    expect((saved.defaultMode as Record<VendorId, unknown>).claude).toBe('default')
    // …but the collaboration draft (rounds 20) is NOT committed — payload keeps 14.
    expect(saved.maxRoundsPerStage).toBe(14)
    // …and the non-page `forge` field passes through untouched.
    expect(saved.forge).toBe('gitlab')
  })

  it('after the saved tab’s echo, the other dirty tab keeps its draft and dirty flag', async () => {
    const w = mountWs(cfg())
    await w.find('[data-testid="default-mode-claude"]').setValue('default')
    const inputs = w.findAll('.project-config-number')
    await inputs[0].setValue(20)
    // Save collaboration; server echoes it (rounds applied, defaultMode unchanged).
    await w.find(SAVE.collab).trigger('click')
    await w.setProps({ workspaceSetting: cfg({ maxRoundsPerStage: 20 }) })
    // Collaboration is now clean…
    expect(w.find('[data-testid="project-config-tab-dirty-collab"]').exists()).toBe(false)
    // …while the default-mode tab keeps its unsaved draft and stays dirty.
    expect((w.find('[data-testid="default-mode-claude"]').element as HTMLSelectElement).value).toBe(
      'default',
    )
    expect(w.find('[data-testid="project-config-tab-dirty-defaultMode"]').exists()).toBe(true)
  })

  it('an unrelated config pushback refreshes clean tabs without reseeding a dirty tab', async () => {
    const w = mountWs(cfg())
    // Dirty the default-mode tab.
    await w.find('[data-testid="default-mode-claude"]').setValue('default')
    // A pushback bumps a collaboration field (clean tab) — no pending save.
    await w.setProps({ workspaceSetting: cfg({ maxSpeechChars: 800 }) })
    // Clean collaboration tab follows the server…
    const inputs = w.findAll('.project-config-number')
    expect((inputs[1].element as HTMLInputElement).value).toBe('800')
    // …and the dirty default-mode draft survives.
    expect((w.find('[data-testid="default-mode-claude"]').element as HTMLSelectElement).value).toBe(
      'default',
    )
    expect(w.find('[data-testid="project-config-tab-dirty-defaultMode"]').exists()).toBe(true)
  })

  it('saving a non-git tab preserves the committed sandbox and does not clear it', async () => {
    const w = mountWs(
      cfg({
        gitBranchMode: 'worktree',
        sandbox: { enabled: true, extraMounts: [{ path: '/opt/cache' }] },
      }),
    )
    // Save the collaboration tab — the committed sandbox must pass through intact.
    await w.find(SAVE.collab).trigger('click')
    const payload = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    expect(payload.sandbox?.enabled).toBe(true)
    expect(payload.sandbox?.extraMounts).toEqual([{ path: '/opt/cache' }])
  })

  it('saving a second tab before the first save echoes does not revert the first save', async () => {
    const w = mountWs(cfg())
    // Save the default-mode tab with an edited value…
    await w.find('[data-testid="default-mode-claude"]').setValue('default')
    await w.find(SAVE.defaultMode).trigger('click')
    // …then, WITHOUT the server echo arriving, edit + save the collaboration tab.
    const inputs = w.findAll('.project-config-number')
    await inputs[0].setValue(20)
    await w.find(SAVE.collab).trigger('click')
    // The second payload must carry the first save's default-mode value (not the
    // stale committed one), or the second save would silently revert the first.
    const emitted = w.emitted('save') as [WorkspaceSettingType][]
    expect(emitted).toHaveLength(2)
    expect((emitted[1][0].defaultMode as Record<VendorId, unknown>).claude).toBe('default')
    expect(emitted[1][0].maxRoundsPerStage).toBe(20)
    // And the saved default-mode tab's dirty flag clears optimistically (no lingering
    // "unsaved" dot before the echo).
    expect(w.find('[data-testid="project-config-tab-dirty-defaultMode"]').exists()).toBe(false)
  })
})

describe('WorkspaceSetting.vue — dirty-tab switch confirmation', () => {
  it('cancelling the confirm keeps the current tab and its draft', async () => {
    const w = mountWs(cfg())
    await w.find('[data-testid="default-mode-claude"]').setValue('default') // dirty defaultMode
    await w.find('[data-testid="project-config-tab-btn-collab"]').trigger('click')
    // Confirm appears; still on default-mode.
    expect(w.find('[data-testid="confirm-overlay"]').exists()).toBe(true)
    expect(panelHidden(w, 'project-config-tab-defaultMode')).toBe(false)
    await w.find('[data-testid="confirm-cancel"]').trigger('click')
    // Stayed on default-mode, draft intact.
    expect(w.find('[data-testid="confirm-overlay"]').exists()).toBe(false)
    expect(panelHidden(w, 'project-config-tab-defaultMode')).toBe(false)
    expect((w.find('[data-testid="default-mode-claude"]').element as HTMLSelectElement).value).toBe(
      'default',
    )
  })

  it('confirming switches tabs and preserves the leaving tab’s draft for later editing', async () => {
    const w = mountWs(cfg())
    await w.find('[data-testid="default-mode-claude"]').setValue('default') // dirty defaultMode
    await w.find('[data-testid="project-config-tab-btn-collab"]').trigger('click')
    await w.find('[data-testid="confirm-accept"]').trigger('click')
    // Switched to collaboration.
    expect(panelHidden(w, 'project-config-tab-collab')).toBe(false)
    expect(panelHidden(w, 'project-config-tab-defaultMode')).toBe(true)
    // default-mode draft neither saved nor discarded: still dirty, no save emitted.
    expect(w.find('[data-testid="project-config-tab-dirty-defaultMode"]').exists()).toBe(true)
    expect(w.emitted('save')).toBeUndefined()
    // Returning to default-mode (clean collaboration ⇒ no confirm) shows the draft.
    await w.find('[data-testid="project-config-tab-btn-defaultMode"]').trigger('click')
    expect((w.find('[data-testid="default-mode-claude"]').element as HTMLSelectElement).value).toBe(
      'default',
    )
  })
})

describe('WorkspaceSetting.vue — header workspace identity', () => {
  const WS: WorkspaceInfo = {
    name: 'c3',
    path: '/Users/dev/workspace/github/very/long/path/c3',
    lastAccessed: 0,
  }

  it('renders the current workspace name and absolute path next to the title', () => {
    const w = mountWs(null, { currentWorkspaceInfo: WS })
    const area = w.find('[data-testid="project-config-workspace"]')
    expect(area.exists()).toBe(true)
    expect(area.text()).toContain('c3')
    expect(area.text()).toContain(WS.path)
  })

  it('exposes the full path via a title attribute (truncated display stays inspectable)', () => {
    const w = mountWs(null, { currentWorkspaceInfo: WS })
    expect(w.find('[data-testid="project-config-workspace-name"]').attributes('title')).toBe(
      WS.path,
    )
  })

  it('renders no identity area (and no placeholder) when the workspace cannot be resolved', () => {
    // null = list arrived but no id match; undefined = prop not passed yet.
    for (const info of [null, undefined]) {
      const w = mountWs(null, { currentWorkspaceInfo: info })
      expect(w.find('[data-testid="project-config-workspace"]').exists()).toBe(false)
      // The title itself still renders, and nothing leaks an `undefined` literal.
      expect(w.find('.project-config-head h2').exists()).toBe(true)
      expect(w.find('.project-config-head').text()).not.toContain('undefined')
    }
  })

  it('updates with no residue when the resolved workspace changes', async () => {
    const w = mountWs(null, { currentWorkspaceInfo: WS })
    const other: WorkspaceInfo = { name: 'other', path: '/tmp/other', lastAccessed: 0 }
    await w.setProps({ currentWorkspaceInfo: other })
    const area = w.find('[data-testid="project-config-workspace"]')
    expect(area.text()).toContain('other')
    expect(area.text()).toContain('/tmp/other')
    expect(area.text()).not.toContain(WS.path)
  })
})

describe('WorkspaceSetting.vue — local observation tab', () => {
  const STATS = {
    windowMs: 24 * 60 * 60 * 1000,
    eligible: 8,
    recovered: 6,
    pending: 2,
    rate: 0.75,
  }

  it('renders the rate alongside the sample counts', () => {
    const w = mountWs(null, { parkRecoveryStats: STATS })
    expect(w.find('[data-testid="park-recovery-rate"]').text()).toBe('75%')
    // The ratio never stands alone: 6/8 is what tells the reader it is thin.
    expect(w.find('[data-testid="park-recovery-samples"]').text()).toContain('6')
    expect(w.find('[data-testid="park-recovery-samples"]').text()).toContain('8')
    expect(w.find('[data-testid="park-recovery-pending"]').text()).toContain('2')
  })

  it('says there are not enough samples rather than showing 0% on an empty denominator', () => {
    const w = mountWs(null, {
      parkRecoveryStats: { ...STATS, eligible: 0, recovered: 0, pending: 3, rate: null },
    })
    const rate = w.find('[data-testid="park-recovery-rate"]')
    expect(rate.exists()).toBe(true)
    expect(rate.text()).not.toContain('%')
    expect(rate.text().length).toBeGreaterThan(0)
  })

  it('reports a failed read as unavailable, with a retry and no figures', async () => {
    const w = mountWs(null, { parkRecoveryError: { code: 'intent.parkStatsUnavailable' } })
    expect(w.find('[data-testid="park-recovery-unavailable"]').exists()).toBe(true)
    // A failure must never fall through to a number the user could act on.
    expect(w.find('[data-testid="park-recovery-rate"]').exists()).toBe(false)

    await w.find('[data-testid="park-recovery-retry"]').trigger('click')
    expect(w.emitted('reloadParkRecovery')).toHaveLength(1)
  })

  it('prefers the failure state even when stale figures are still in hand', () => {
    const w = mountWs(null, {
      parkRecoveryStats: STATS,
      parkRecoveryError: { code: 'intent.parkStatsUnavailable' },
    })
    expect(w.find('[data-testid="park-recovery-unavailable"]').exists()).toBe(true)
    expect(w.find('[data-testid="park-recovery-rate"]').exists()).toBe(false)
  })

  it('always states the scope of the data and the decision rule', () => {
    const w = mountWs(null, { parkRecoveryStats: STATS })
    expect(w.find('[data-testid="park-recovery-scope"]').text().length).toBeGreaterThan(0)
    expect(w.find('[data-testid="park-recovery-decision"]').text().length).toBeGreaterThan(0)
  })

  it('has no Save button and never goes dirty', async () => {
    const w = mountWs(cfg(), { parkRecoveryStats: STATS })
    expect(w.find('[data-testid="project-config-save-observability"]').exists()).toBe(false)

    // Switching to it, and away again, must never raise the unsaved-changes confirm:
    // the tab owns no field, so it cannot hold an unsaved edit.
    await w.find('[data-testid="project-config-tab-btn-observability"]').trigger('click')
    expect(panelHidden(w, 'project-config-tab-observability')).toBe(false)
    await w.find('[data-testid="project-config-tab-btn-collab"]').trigger('click')
    expect(panelHidden(w, 'project-config-tab-collab')).toBe(false)
  })

  it('keeps the observation out of every save payload', async () => {
    const w = mountWs(cfg(), { parkRecoveryStats: STATS })
    await w.find(SAVE.collab).trigger('click')
    const payload = w.emitted('save')![0][0] as Record<string, unknown>
    for (const key of Object.keys(payload)) {
      expect(key.toLowerCase()).not.toContain('park')
      expect(key.toLowerCase()).not.toContain('recovery')
    }
  })
})

describe('WorkspaceSetting.vue — external MCP access tab', () => {
  const BASE_URL = 'http://192.168.1.10:3000'

  it('renders the access section under its own panel', async () => {
    const w = mountWs(cfg(), { baseUrl: BASE_URL })
    await w.find('[data-testid="project-config-tab-btn-externalMcp"]').trigger('click')
    expect(panelHidden(w, 'project-config-tab-externalMcp')).toBe(false)
    expect(w.findAll('[data-testid="workspace-external-mcp"]')).toHaveLength(1)
  })

  it('has no Save button and never goes dirty — it owns no configuration', async () => {
    const w = mountWs(cfg(), { baseUrl: BASE_URL })
    expect(w.find('[data-testid="project-config-save-externalMcp"]').exists()).toBe(false)

    await w.find('[data-testid="project-config-tab-btn-externalMcp"]').trigger('click')
    expect(panelHidden(w, 'project-config-tab-externalMcp')).toBe(false)
    await w.find('[data-testid="project-config-tab-btn-collab"]').trigger('click')
    expect(panelHidden(w, 'project-config-tab-collab')).toBe(false)
  })

  it('keeps the access info out of every save payload', async () => {
    const w = mountWs(cfg(), { baseUrl: BASE_URL })
    await w.find(SAVE.collab).trigger('click')
    const payload = w.emitted('save')![0][0] as Record<string, unknown>
    for (const key of Object.keys(payload)) {
      expect(key.toLowerCase()).not.toContain('mcp')
      expect(key.toLowerCase()).not.toContain('baseurl')
    }
  })

  it('forwards the jump to where access is actually edited', async () => {
    const w = mountWs(cfg(), { baseUrl: '', isAdmin: true })
    await w.find('[data-testid="project-config-tab-btn-externalMcp"]').trigger('click')
    await w.get('[data-testid="workspace-external-mcp-goto"]').trigger('click')
    expect(w.emitted('gotoSystemSettings')).toHaveLength(1)
  })

  it('forwards a refresh of the derived accessor list instead of deriving one', async () => {
    const w = mountWs(cfg(), { workspaceAccessors: ['root'] })
    await w.find('[data-testid="project-config-tab-btn-externalMcp"]').trigger('click')
    await w.get('[data-testid="workspace-external-mcp-reload"]').trigger('click')
    expect(w.emitted('reloadWorkspaceAccessors')).toHaveLength(1)
  })
})

describe('local observation copy', () => {
  const locales = ['en', 'zh', 'ja', 'ko', 'ru'] as const

  it('states the retention window and the decision thresholds in every locale', () => {
    for (const loc of locales) {
      const json = JSON.parse(
        readFileSync(resolve(__dirname, `../../locales/${loc}.json`), 'utf8'),
      ) as { workspaceSetting: { observability: { parkRecovery: Record<string, string> } } }
      const copy = json.workspaceSetting.observability.parkRecovery
      // Scope: local-only, 90-day rolling retention, no free text, never sent out.
      expect(copy.scope, loc).toContain('90')
      // Decision: 60% positive, 70% strong, 2–4 week review before the P1/P2 call.
      expect(copy.decision, loc).toContain('60')
      expect(copy.decision, loc).toContain('70')
      // en/zh/ru use an en dash, ja a wave dash, ko a tilde — all mean "2 to 4 weeks".
      expect(copy.decision, loc).toMatch(/2\s*[-–—~〜～]\s*4/)
      expect(copy.decision, loc).toContain('P1/P2')
    }
  })
})

describe('WorkspaceSetting.vue — automation tab', () => {
  it('renders the automation tab: gate toggle + concurrent-dev input seeded from config', () => {
    const w = mountWs(cfg({ automationEnabled: true, automationConcurrency: 5 }))
    const toggle = w.find('[data-testid="automation-enabled"]').element as HTMLInputElement
    expect(toggle.checked).toBe(true)
    const input = w.find('[data-testid="automation-concurrency"]').element as HTMLInputElement
    expect(input.value).toBe('5')
    expect(input.getAttribute('min')).toBe('1')
    expect(input.getAttribute('step')).toBe('1')
  })

  it('defaults the gate to enabled and the cap to 2 when config omits them', () => {
    const w = mountWs(cfg({ automationEnabled: undefined, automationConcurrency: undefined }))
    const toggle = w.find('[data-testid="automation-enabled"]').element as HTMLInputElement
    expect(toggle.checked).toBe(true)
    const input = w.find('[data-testid="automation-concurrency"]').element as HTMLInputElement
    expect(input.value).toBe('2')
  })

  it('seeds a closed gate from config', () => {
    const w = mountWs(cfg({ automationEnabled: false }))
    const toggle = w.find('[data-testid="automation-enabled"]').element as HTMLInputElement
    expect(toggle.checked).toBe(false)
  })

  it('emits only the automation whitelist fields on the automation tab save', async () => {
    const w = mountWs(cfg({ automationEnabled: true, automationConcurrency: 3 }))
    await w.find('[data-testid="automation-enabled"]').setValue(false)
    await w.find('[data-testid="automation-concurrency"]').setValue(6)
    await w.find(SAVE.automation).trigger('click')
    const emitted = w.emitted('save') as [WorkspaceSettingType][]
    expect(emitted).toBeTruthy()
    const payload = emitted[0][0]
    expect(payload.automationEnabled).toBe(false)
    expect(payload.automationConcurrency).toBe(6)
    // Non-automation fields keep their committed values untouched (no draft leakage).
    expect(payload.maxRoundsPerStage).toBe(14)
    expect(payload.devSkill).toBe('/my-skill')
  })

  it('defaults queue scheduling interval to 1 minute and saves each option', async () => {
    const w = mountWs(null)
    const select = w.find('[data-testid="queue-scheduler-interval-minutes"]')
      .element as HTMLSelectElement
    expect(select.value).toBe('1')
    await w.find('[data-testid="queue-scheduler-interval-minutes"]').setValue('30')
    await w.find(SAVE.automation).trigger('click')
    expect(
      (w.emitted('save') as [WorkspaceSettingType][])[0][0].queueSchedulerIntervalMinutes,
    ).toBe(30)

    const w2 = mountWs(cfg({ queueSchedulerIntervalMinutes: 10 }))
    expect(
      (w2.find('[data-testid="queue-scheduler-interval-minutes"]').element as HTMLSelectElement)
        .value,
    ).toBe('10')
  })

  it('can turn off queue auto-merge after it was enabled', async () => {
    const w = mountWs(cfg({ queueAutoMergeEnabled: true }))
    const toggle = w.find('[data-testid="queue-auto-merge-enabled"]').element as HTMLInputElement
    expect(toggle.checked).toBe(true)
    await w.find('[data-testid="queue-auto-merge-enabled"]').setValue(false)
    await w.find(SAVE.automation).trigger('click')
    const emitted = w.emitted('save') as [WorkspaceSettingType][]
    expect(emitted).toBeTruthy()
    expect(emitted[0][0].queueAutoMergeEnabled).toBe(false)
  })
})

describe('WorkspaceSetting.vue — optional spec review', () => {
  it('defaults off and shows machine approval only while review is required', async () => {
    const w = mountWs(cfg({ sddEnabled: true, specMachineApprovalEnabled: true }))
    const review = w.find('[data-testid="spec-review-required"]')
    expect((review.element as HTMLInputElement).checked).toBe(false)
    expect(w.find('[data-testid="spec-machine-approval-enabled"]').exists()).toBe(false)
    await review.setValue(true)
    expect(w.find('[data-testid="spec-machine-approval-enabled"]').exists()).toBe(true)
    await w.find(SAVE.collab).trigger('click')
    expect((w.emitted('save') as [WorkspaceSettingType][])[0][0].specReviewRequired).toBe(true)
    await review.setValue(false)
    expect(w.find('[data-testid="spec-machine-approval-enabled"]').exists()).toBe(false)
    await w.find(SAVE.collab).trigger('click')
    expect((w.emitted('save') as [WorkspaceSettingType][])[1][0].specReviewRequired).toBe(false)
  })
})

describe('WorkspaceSetting.vue — session retention', () => {
  it('defaults to 15 days and offers a minimum of one day', () => {
    const w = mountWs(null)
    const input = w.get('[data-testid="session-retention-days"]')
    expect((input.element as HTMLInputElement).value).toBe('15')
    expect(input.attributes('min')).toBe('1')
  })

  it('saves whole days independently from other tab drafts', async () => {
    const w = mountWs(cfg({ sessionRetentionDays: 30, automationConcurrency: 2 }))
    await w.get('[data-testid="session-retention-days"]').setValue(7.9)
    await w.get('[data-testid="automation-concurrency"]').setValue(5)
    await w.get('[data-testid="project-config-save-sessions"]').trigger('click')
    const saved = (w.emitted('save') as [WorkspaceSettingType][])[0][0]
    expect(saved.sessionRetentionDays).toBe(7)
    expect(saved.automationConcurrency).toBe(2)
  })

  it('preserves retention when saving another tab', async () => {
    const w = mountWs(cfg({ sessionRetentionDays: 30 }))
    await w.get('[data-testid="session-retention-days"]').setValue(5)
    await w.get(SAVE.automation).trigger('click')
    expect((w.emitted('save') as [WorkspaceSettingType][])[0][0].sessionRetentionDays).toBe(30)
  })
})
