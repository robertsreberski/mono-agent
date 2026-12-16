import { createContext, useContext } from "react";
import type { WebUploadAttachmentAdapter } from "./attachment-adapter";
export interface RecordedAudioState {
  readonly adapter: WebUploadAttachmentAdapter;
  readonly busy: boolean;
  readonly notesBlocked?: boolean;
  readonly checking?: boolean;
  readonly error?: string;
  readonly notice?: string;
  readonly uncertain: boolean;
  readonly pending?: boolean;
  readonly recordingsLoaded?: boolean;
  readonly browserMode?: import("./browser-choice").BrowserMode;
  readonly computerUse?: true;
  readonly text?: string;
  readonly files?: readonly { id: string; file?: File; name: string; contentType?: string; recorded: boolean }[];
  readonly remove?: () => void;
  readonly retry: () => void;
}
export const RecordedAudioContext = createContext<RecordedAudioState | null>(null);
export const useRecordedAudio = () => useContext(RecordedAudioContext);
