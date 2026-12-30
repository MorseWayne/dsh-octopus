import type { RoleMemoryMode, RoleProfile } from '../core/role-profiles.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import type { RoutingDraft, RoutingEditor } from './routing-editor.ts';

const MEMORY_OPTIONS: readonly { value: RoleMemoryMode; zh: string; en: string }[] = [
  { value: 'inherit', zh: '遵循现有策略', en: 'Inherit host policy' },
  { value: 'enabled', zh: '允许 Mnemon 只读', en: 'Enable Mnemon read-only' },
  { value: 'disabled', zh: '关闭 Mnemon', en: 'Disable Mnemon' },
];

function nextProfileId(profiles: Readonly<Record<string, RoleProfile>>): string {
  for (let index = 1; index <= 64; index++) {
    const id = `role-${index}`;
    if (!profiles[id]) return id;
  }
  return `role-${Date.now().toString(36)}`.replace(/[^a-z0-9_-]/g, '').slice(0, 64);
}

export function RoleProfilesEditor({ draft, editor, disabled, locale }: {
  draft: RoutingDraft;
  editor: RoutingEditor;
  disabled: boolean;
  locale: 'zh' | 'en';
}) {
  const profiles = draft.profiles ?? {};
  const entries = Object.values(profiles);
  const text = (zh: string, en: string) => locale === 'zh' ? zh : en;
  const update = (profileId: string, patch: Partial<Omit<RoleProfile, 'outputContract'>> & { outputContract?: string | undefined }) => {
    const current = profiles[profileId];
    if (!current) return;
    const { outputContract, ...rest } = patch;
    const next: RoleProfile = { ...current, ...rest, revision: current.revision + 1 };
    if (outputContract !== undefined) next.outputContract = outputContract;
    else if (Object.hasOwn(patch, 'outputContract')) delete next.outputContract;
    editor.edit({ ...draft, profiles: { ...profiles, [profileId]: next } });
  };
  const add = () => {
    if (entries.length >= 64) return;
    const profileId = nextProfileId(profiles);
    editor.edit({ ...draft, profiles: { ...profiles, [profileId]: {
      profileId, revision: 1, name: profileId, purpose: text('补充该角色的工作目的', 'Describe this role purpose'),
      responsibilities: [text('填写一项职责', 'Add one responsibility')], memoryMode: 'inherit', enabled: true,
    } } });
  };
  const remove = (profileId: string) => {
    const nextProfiles = { ...profiles };
    delete nextProfiles[profileId];
    const nextRoutes = { ...draft.scenarioRoutes };
    for (const [id, rule] of Object.entries(nextRoutes)) {
      if (rule?.profile !== profileId) continue;
      const next = { ...rule };
      delete next.profile;
      if (next.primary || next.fallback || next.effort || next.needsLocalTarget) nextRoutes[id] = next;
      else delete nextRoutes[id];
    }
    editor.edit({ ...draft, ...(Object.keys(nextProfiles).length ? { profiles: nextProfiles } : {}),
      ...(Object.keys(nextRoutes).length ? { scenarioRoutes: nextRoutes } : {}) });
  };
  return <details className="dtr-advanced" open>
    <summary>{text('角色定义', 'Role definitions')}</summary>
    <p className="dtr-muted">{text('只配置职责、输出契约和记忆策略。模型、账号和工具权限继续由现有路由与宿主策略管理。',
      'Configure responsibilities, output contract and memory mode only. Models, accounts and tool permissions remain owned by routing and the host policy.')}</p>
    {entries.map(profile => <div className="dtr-note" key={profile.profileId} data-role-profile-editor={profile.profileId}>
      <div className="dtr-section-subhead"><strong><code>{profile.profileId}</code></strong>
        <button type="button" disabled={disabled} onClick={() => remove(profile.profileId)}>{text('删除角色', 'Remove role')}</button>
      </div>
      <label className="dtr-field">{text('名称', 'Name')}
        <input disabled={disabled} value={profile.name} onChange={event => update(profile.profileId, { name: event.currentTarget.value })}/>
      </label>
      <label className="dtr-field">{text('目的', 'Purpose')}
        <textarea disabled={disabled} rows={2} value={profile.purpose} onChange={event => update(profile.profileId, { purpose: event.currentTarget.value })}/>
      </label>
      <label className="dtr-field">{text('职责', 'Responsibilities')}
        <textarea disabled={disabled} rows={2} value={profile.responsibilities.join(', ')} onChange={event => update(profile.profileId, {
          responsibilities: event.currentTarget.value.split(/[\n,]/).map(item => item.trim()).filter(Boolean),
        })}/>
      </label>
      <label className="dtr-field">{text('输出契约', 'Output contract')}
        <textarea disabled={disabled} rows={2} value={profile.outputContract ?? ''} onChange={event => update(profile.profileId, {
          outputContract: event.currentTarget.value || undefined,
        })}/>
      </label>
      <div className="dtr-inline">
        <label className="dtr-check"><input type="checkbox" disabled={disabled} checked={profile.enabled}
          onChange={event => update(profile.profileId, { enabled: event.currentTarget.checked })}/>{text('启用', 'Enabled')}</label>
        <OctopusSelect disabled={disabled} size="sm" aria-label={text('记忆策略', 'Memory mode')}
          value={profile.memoryMode} onChange={value => update(profile.profileId, { memoryMode: value as RoleMemoryMode })}
          options={MEMORY_OPTIONS.map(option => ({ value: option.value, label: locale === 'zh' ? option.zh : option.en }))}/>
      </div>
    </div>)}
    <button type="button" disabled={disabled || entries.length >= 64} onClick={add}>{text('新增角色', 'Add role')}</button>
  </details>;
}
