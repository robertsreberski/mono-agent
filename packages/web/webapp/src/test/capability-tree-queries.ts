import { fireEvent, waitFor } from "@testing-library/react";

export const capabilityGroup = (id: string) => document.querySelector<HTMLDetailsElement>(`#capability-group-${id}`)!;
export const capabilityNode = (id: string) => document.querySelector<HTMLDetailsElement>(`#capability-${id}.cap-node`)!;

export async function expandCapability(id: string) {
  const row = await waitFor(() => {
    const node = capabilityNode(id);
    if (!node) throw new Error(`Capability ${id} is not rendered`);
    return node;
  });
  const group = row.closest<HTMLDetailsElement>(".cap-group")!;
  for (const disclosure of [group, row]) {
    if (!disclosure.open) fireEvent.click(disclosure.querySelector("summary")!);
  }
  return row;
}
