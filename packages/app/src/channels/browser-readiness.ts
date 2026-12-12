import type { BrowserReadinessOperator } from "@mono-agent/channel-operator";

// Only the app's final, wrapped TUI responder carries the check. Never a
// channel id, plugin-supplied callback or arbitrary AgentResponder property.
const operators = new WeakMap<object, BrowserReadinessOperator>();
export function bindBrowserReadiness(responder: object, operator: BrowserReadinessOperator): void {
  operators.set(responder, operator);
}
export function browserReadinessFor(responder: object, sourceId: string | undefined) {
  const operator = operators.get(responder);
  return operator?.sourceId === sourceId ? operator : undefined;
}
