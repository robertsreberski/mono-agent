import { ComposerPrimitive, unstable_useComposerInput } from "@assistant-ui/react";
import { useRef, type ReactNode } from "react";
import { ComposerInput } from "../../components/ComposerInput";
import type { ComposerInputHandle } from "../../composer-input";
import { StoryRuntime } from "../runtime";

function Field() {
  const { value, setText } = unstable_useComposerInput();
  const inputRef = useRef<ComposerInputHandle>(null);
  return <ComposerInput inputRef={inputRef} value={value} setText={setText} placeholder="Message"
    canUpload={false} onChange={() => {}} onSelectionChange={() => {}} />;
}

export function ExampleComposer({ children }: { readonly children: ReactNode }) {
  return <StoryRuntime>
    <ComposerPrimitive.Unstable_TriggerPopoverRoot>
      <ComposerPrimitive.Root className="composer-root">
        <Field />
        {children}
      </ComposerPrimitive.Root>
    </ComposerPrimitive.Unstable_TriggerPopoverRoot>
  </StoryRuntime>;
}
