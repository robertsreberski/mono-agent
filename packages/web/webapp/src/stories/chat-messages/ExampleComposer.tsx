import { ComposerPrimitive, unstable_useComposerInput } from "@assistant-ui/react";
import { useRef, useState } from "react";
import { RichComposerInput } from "../../components/RichComposerInput";
import { useComposerSuggestions } from "../../components/use-composer-suggestions";
import type { ComposerInputHandle, ComposerRange } from "../../composer-input";
import type { SkillInfo } from "../../types";
import { StoryRuntime } from "../runtime";

function Field({ skills }: { readonly skills: readonly SkillInfo[] }) {
  const { value, setText } = unstable_useComposerInput();
  const inputRef = useRef<ComposerInputHandle>(null);
  const [selection, setSelection] = useState<ComposerRange>({ start: 0, end: 0 });
  const suggestions = useComposerSuggestions({
    inputRef, text: value, selection,
    context: {
      scope: "example", settled: true, running: false, canCreate: true, voiceBusy: false, canUpload: false, hasContext: true,
      canCompact: true, compacting: false, hasSettings: false, hasOverride: false, models: [], model: "",
      effort: "", catalogStates: [], skills, references: [],
    },
    actions: { voice() {}, attach() {}, browser() {}, computer() {}, route() {}, context() {}, compact() {}, stop() {}, create() {}, browse() {} },
  });
  return <ComposerPrimitive.Root className="composer-root">
    {suggestions.popover}
    <RichComposerInput inputRef={inputRef} value={value} setText={setText} placeholder="Message" suggestions={suggestions}
      canUpload={false} onChange={suggestions.localEdit} onSelectionChange={() => setSelection(inputRef.current!.getSelection())} />
  </ComposerPrimitive.Root>;
}

export function ExampleComposer({ skills = [] }: { readonly skills?: readonly SkillInfo[] }) {
  return <StoryRuntime><Field skills={skills} /></StoryRuntime>;
}
