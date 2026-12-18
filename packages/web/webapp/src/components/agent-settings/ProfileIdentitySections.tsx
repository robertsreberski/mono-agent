import { useId } from "react";
import { SETTINGS_V2_PROMPT_BYTES } from "../../../../../channel-operator/src/agent-settings-v2.js";
import { Text } from "./ExpandedSettings";
import { FieldNote, SheetField } from "./SettingsSheet";
import type { ProfileIssue, ProfileView, SubagentsAction } from "./subagent-draft";

const bytes = (value: string) => new TextEncoder().encode(value).length;
export interface SectionProps {
  readonly view: ProfileView;
  readonly dispatch: (action: SubagentsAction) => void;
  readonly locked: boolean;
  /** The parent agent's name. */
  readonly label: string;
  readonly issues: readonly ProfileIssue[];
}
export const problemOf = (issues: readonly ProfileIssue[], cell: ProfileIssue["cell"]) => issues.filter((issue) => issue.cell === cell).map(({ text }) => text).join(" ") || undefined;

/** Who it is: its fixed or new name and when the parent should start it. */
export function ProfileIdentity({ view, dispatch, locked, label, issues, fixedName }: SectionProps & { readonly fixedName: boolean }) {
  const id = useId();
  const nameProblem = problemOf(issues, "name");
  const set = (key: "name" | "description", value: string | null) => dispatch({ type: "profile-cell", index: view.index, key, value });
  return <section className="sa-sheet-group" aria-labelledby={`${id}-who`}><h3 id={`${id}-who`}>Who it is</h3>
    {fixedName ? <SheetField label="Name"><code>{view.name}</code><p className="settings-row-note">Fixed after the first save. {label} starts it by this name.</p></SheetField>
      : <SheetField label="Name" htmlFor={`${id}-name`}>
        <Text id={`${id}-name`} maxLength={40} disabled={locked} value={view.name} placeholder="reviewer" aria-invalid={nameProblem !== undefined || undefined} aria-describedby={`${id}-name-note`}
          onChange={(event) => set("name", event.currentTarget.value.trim() || null)} />
        <FieldNote id={`${id}-name-note`} problem={view.name === "" ? undefined : nameProblem}>Lowercase letters, digits and hyphens. It can’t be changed after the first save.</FieldNote>
      </SheetField>}
    <SheetField label="When to use" htmlFor={`${id}-description`}>
      <textarea className="settings-textarea" id={`${id}-description`} rows={2} maxLength={512} disabled={locked} value={view.description} placeholder="Checks a finished draft for mistakes."
        aria-describedby={`${id}-description-note`}
        onChange={(event) => { if (bytes(event.currentTarget.value) <= 512) set("description", event.currentTarget.value || null); }} />
      <FieldNote id={`${id}-description-note`}>{label} reads this to decide when to start this subagent.</FieldNote>
    </SheetField>
  </section>;
}

/** Its instructions: written here (saved text stays hidden) or a file in the agent folder. */
export function ProfileInstructions({ view, dispatch, locked, mode, onMode, fileUnavailable }: SectionProps & {
  readonly mode: "prompt" | "promptPath"; readonly onMode: (mode: "prompt" | "promptPath") => void; readonly fileUnavailable: boolean;
}) {
  const id = useId();
  const inline = typeof view.cells.prompt === "string" ? view.cells.prompt : "";
  const set = (key: "prompt" | "promptPath", value: string | null) => dispatch({ type: "profile-cell", index: view.index, key, value });
  return <section className="sa-sheet-group" aria-labelledby={`${id}-instructions`}><h3 id={`${id}-instructions`}>Instructions</h3>
    <div className="sa-segmented" role="radiogroup" aria-label="Instructions source">
      {([["prompt", "Write here"], ["promptPath", "Use a file"]] as const).map(([value, text]) => <label key={value} className={mode === value ? "is-selected" : undefined}>
        <input type="radio" name={`${id}-mode`} checked={mode === value} disabled={locked || (value === "promptPath" && fileUnavailable)} onChange={() => onMode(value)} />{text}</label>)}
    </div>
    {mode === "prompt" ? <SheetField wide label="Instructions" htmlFor={`${id}-prompt`}>
      <textarea className="settings-textarea" id={`${id}-prompt`} rows={6} disabled={locked} maxLength={SETTINGS_V2_PROMPT_BYTES} value={inline}
        placeholder={view.instructions.kind === "inline-saved" ? "Saved instructions are hidden. Enter text to replace them." : "What should this subagent do, and how should it report back?"}
        onChange={(event) => { if (bytes(event.currentTarget.value) <= SETTINGS_V2_PROMPT_BYTES) set("prompt", event.currentTarget.value || null); }} />
      <p className="settings-row-note">{inline ? `${bytes(inline).toLocaleString()} of ${SETTINGS_V2_PROMPT_BYTES.toLocaleString()} bytes.`
        : view.instructions.kind === "inline-saved" ? `${view.instructions.bytes.toLocaleString()} bytes saved. The console never shows saved instructions; Review shows only their size.`
        : "Review shows the size, not the text."} Keep long instructions in a Markdown file in the agent folder.</p>
    </SheetField>
      : <SheetField label="File" htmlFor={`${id}-path`}>
        <Text id={`${id}-path`} disabled={locked || fileUnavailable} maxLength={512} placeholder="prompts/reviewer.md" value={typeof view.cells.promptPath === "string" ? view.cells.promptPath : ""}
          onChange={(event) => set("promptPath", event.currentTarget.value || null)} />
        <p className="settings-row-note">{fileUnavailable ? "Prompt files aren’t available on Windows." : "A file in the agent folder. Create and edit it there; the console never reads its contents."}</p>
      </SheetField>}
  </section>;
}
