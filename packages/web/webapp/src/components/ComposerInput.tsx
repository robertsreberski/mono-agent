import type { RefObject } from "react";
import type { ComposerInputHandle } from "../composer-input";
import { RichComposerInput } from "./RichComposerInput";
import { TextareaComposerInput } from "./TextareaComposerInput";

export interface ComposerInputProps {
  readonly inputRef: RefObject<ComposerInputHandle | null>;
  readonly value: string;
  readonly setText: (text: string) => void;
  readonly placeholder: string;
  readonly canUpload: boolean;
  readonly onChange: (text: string, programmatic?: boolean) => void;
  readonly onSelectionChange: () => void;
  readonly suggestions?: {
    readonly confirmEnter: () => boolean;
    readonly onKeyDown: (event: KeyboardEvent) => boolean;
    readonly setComposing: (value: boolean) => void;
    readonly aria: { "aria-expanded": boolean; "aria-controls"?: string; "aria-activedescendant"?: string };
  };
  readonly resolveThreadReference?: (id: string) => { id: string; title: string } | undefined;
  readonly selectThread?: (id: string) => void;
}

// Temporary build-time rollback. Never switch editing surfaces mid-draft.
export const ComposerInput = import.meta.env.VITE_COMPOSER_INPUT === "textarea"
  ? TextareaComposerInput : RichComposerInput;
