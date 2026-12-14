import type { ComposerInputHandle } from "../../composer-input";
import { Dialog } from "@base-ui/react/dialog";
import { Command } from "cmdk";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

import { isUsableSkill, rankSkills } from "../../skill-discovery";
import type { SkillInfo, SkillRegistryState } from "../../types";
import { Icon } from "../Icon";

export interface SkillBrowserProps {
  readonly triggerRef?: RefObject<HTMLButtonElement | null>;
  readonly agentLabel: string | undefined;
  readonly registry: SkillRegistryState;
  readonly onBeforeOpen: () => void;
  readonly composerInputRef: RefObject<ComposerInputHandle | null>;
  readonly onSelect: (name: string) => void;
}

const statusLabel = (skill: SkillInfo): string => {
  if (skill.availability === "inlined") return "In prompt";
  if (skill.availability === "on-demand") return "On demand";
  if (skill.unavailableReason === "read-skill-disabled") return "ReadSkill disabled";
  if (skill.unavailableReason === "unsupported-name") return "Unsupported name";
  return "Not selected";
};

export function SkillBrowser({
  triggerRef,
  agentLabel,
  registry,
  onBeforeOpen,
  composerInputRef,
  onSelect,
}: SkillBrowserProps) {
  const [open, setOpen] = useState(false);
  const selectedRef = useRef(false);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const visible = useMemo(() => rankSkills(registry.items, query, {
    includeUnavailable: true,
    limit: 256,
  }), [query, registry.items]);
  const canInsert = registry.status === "ready";

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger
        ref={triggerRef}
        type="button"
        className="icon-button composer-tool"
        aria-label="Browse skills"
        title="Browse skills"
        disabled={agentLabel === undefined}
        onClick={() => {
          selectedRef.current = false;
          onBeforeOpen();
        }}
      >
        <Icon name="book" size={17} />
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="skill-browser-backdrop" />
        <Dialog.Popup
          className="skill-browser-popup"
          initialFocus={(interaction) => interaction === "keyboard" ? searchRef.current : null}
          // Only a selection returns to the composer; Escape, close and backdrop
          // retain Base UI's normal return to the book trigger.
          finalFocus={() => selectedRef.current ? composerInputRef.current?.element ?? null : true}
        >
          <header className="skill-browser-header">
            <span>
              <Dialog.Title>Skills</Dialog.Title>
              <Dialog.Description>
                Browse skills for {agentLabel ?? "the active agent"}. Selecting one only inserts its reference.
              </Dialog.Description>
            </span>
            <Dialog.Close className="icon-button" aria-label="Close skills">
              <Icon name="close" size={16} />
            </Dialog.Close>
          </header>
          <Command
            className="skill-browser-command"
            label="Search skills"
            loop
            shouldFilter={false}
          >
            <div className="skill-browser-search">
              <Icon name="search" size={16} />
              <Command.Input
                ref={searchRef}
                value={query}
                onValueChange={setQuery}
                placeholder="Search names and descriptions…"
                aria-label="Search skills"
              />
            </div>
            <SkillRegistryNotice registry={registry} />
            <Command.List className="skill-browser-list" aria-label="Skills">
              {visible.map((skill) => {
                const selectable = canInsert && isUsableSkill(skill);
                return (
                  <Command.Item
                    key={skill.name}
                    value={skill.name}
                    className="skill-browser-item"
                    disabled={!selectable}
                    aria-label={`${skill.reference ?? skill.name}, ${statusLabel(skill)}. ${skill.description}`}
                    onSelect={() => {
                      if (!selectable) return;
                      selectedRef.current = true;
                      // Commit the close before focusing outside the modal trap.
                      // Keep insertion/focus in this activation task, not a later rAF.
                      flushSync(() => setOpen(false));
                      onSelect(skill.name);
                    }}
                  >
                    <span className="skill-browser-item-icon"><Icon name="book" size={16} /></span>
                    <span className="skill-browser-item-copy">
                      <strong>{skill.reference ?? skill.name}</strong>
                      <small>{skill.description}</small>
                    </span>
                    <span className="skill-status" data-availability={skill.availability}>
                      {statusLabel(skill)}
                    </span>
                  </Command.Item>
                );
              })}
              {registry.status === "ready" && visible.length === 0 && (
                <div className="skill-browser-empty" role="status">
                  {registry.items.length === 0 ? "No skills are installed for this agent." : "No matching skills."}
                </div>
              )}
            </Command.List>
          </Command>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function SkillRegistryNotice({ registry }: { readonly registry: SkillRegistryState }) {
  let message: string | undefined;
  switch (registry.status) {
    case "loading": message = "Loading skills…"; break;
    case "stale": message = "Showing a stale snapshot. Reconnect before inserting a skill."; break;
    case "error": message = "The agent could not load its skill registry."; break;
    case "unsupported": message = "This agent version does not expose skill discovery."; break;
    case "offline": message = "This agent is offline."; break;
    case "ready":
      message = registry.truncated === true
        ? `Showing ${registry.items.length} of ${registry.total} skills.`
        : undefined;
      break;
  }
  return message === undefined
    ? null
    : <p className="skill-browser-notice" role="status">{message}</p>;
}
