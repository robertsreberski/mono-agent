import { SETTINGS_V2_MAX_ROWS, type SettingsV2Row } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { Icon } from "../Icon";
import { ACCESS_TEXT } from "./ProfileAccessSection";
import type { ProfileView } from "./subagent-draft";

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** One profile as three facts: which models (and its default), its access level and its instructions. */
function ProfileRow({ view, incomplete, onOpen }: { readonly view: ProfileView; readonly incomplete: boolean; readonly onOpen: () => void }) {
  const models = view.all ? `All models · ${view.defaultAlias ?? "parent’s model"}` : view.listed.length === 0 ? "Parent’s model only"
    : `${plural(view.listed.length, "model")} · ${view.defaultAlias ?? "parent’s model"}`;
  const { instructions } = view;
  return <button type="button" id={`subagent-profile-${view.key}`} className="sa-profile" onClick={onOpen} aria-haspopup="dialog">
    <span className="sa-profile-main"><span className="sa-profile-name">{view.name || "New profile"}
      {incomplete ? <span className="settings-chip is-warning">Needs attention</span> : view.isNew ? <span className="settings-chip is-accent">New</span> : view.dirty && <span className="settings-chip is-warning">Edited</span>}</span>
      <span className="sa-profile-desc">{view.description || "No description yet"}</span></span>
    <span className="sa-profile-facts">
      <span className="sa-fact is-own" title={view.all ? "Every approved model, now and later" : `Only ${view.listed.join(", ") || "the parent’s current model"}`}><Icon name="agent" size={12} />{models}</span>
      <span className={`sa-fact${view.access === "unrestricted" ? " is-danger" : ""}`}>{ACCESS_TEXT[view.access][0]} access</span>
      {view.overrides > 0 && <span className="sa-fact is-own"><Icon name="settings" size={12} />Tool overrides</span>}
      <span className="sa-fact" title="Instructions">{instructions.kind === "file" ? <code>{instructions.path}</code> : instructions.kind === "none" ? "No instructions" : `${instructions.bytes.toLocaleString()} B written here`}</span>
    </span>
    <Icon name="chevron" size={14} className="sa-profile-chevron" />
  </button>;
}

/** The profile list, removed saved profiles with Restore, or the empty state. */
export function SubagentProfileList({ views, removed, query, locked, full, incomplete, emptyNote, onOpen, onRestore }: {
  readonly views: readonly ProfileView[]; readonly removed: readonly SettingsV2Row[]; readonly query: string; readonly locked: boolean;
  /** As many profiles as an agent may have: a removed one comes back only after another is removed. */
  readonly full: boolean;
  readonly incomplete: (view: ProfileView) => boolean; readonly emptyNote: string;
  readonly onOpen: (view: ProfileView) => void; readonly onRestore: (row: SettingsV2Row) => void;
}) {
  const q = query.trim().toLowerCase();
  const visible = views.filter((view) => q === "" || view.name.toLowerCase().includes(q) || view.description.toLowerCase().includes(q));
  if (views.length === 0 && removed.length === 0) return <div className="sa-empty"><strong>No profiles yet.</strong><p className="settings-row-note">{emptyNote}</p></div>;
  return <ul className="sa-profile-list" aria-label="Profiles">
    {visible.map((view) => <li key={view.key}><ProfileRow view={view} incomplete={incomplete(view)} onOpen={() => onOpen(view)} /></li>)}
    {q !== "" && visible.length === 0 && <li className="settings-row-note sa-no-match">No profile matches “{query}”.</li>}
    {removed.map((row) => <li key={row.handle} className="sa-removed"><s>{String(row.cells.name ?? "profile")}</s><span>Removed</span>
      <button type="button" className="settings-button" disabled={locked || full} aria-describedby={full ? "sa-profiles-full" : undefined} onClick={() => onRestore(row)}>Restore</button></li>)}
    {full && removed.length > 0 && <li id="sa-profiles-full" className="settings-row-note">At most {SETTINGS_V2_MAX_ROWS} profiles. Remove another profile to restore one.</li>}
  </ul>;
}
