import { type Api, type Model } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";

// Pi's literal overload is for statically known pairs. Dynamic references
// are checked by Pi's lookup and return undefined when there is no chat row.
export const getNativePiModel = getBuiltinModel as (provider: string, id: string) => Model<Api> | undefined;
