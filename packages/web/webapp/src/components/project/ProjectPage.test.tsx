import "@testing-library/jest-dom/vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Fragment, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agent, project, thread } from "../../test/fixtures";
import type { ThreadSummary } from "../../types";

const storeMock = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
vi.mock("../../console-store", () => ({
  useConsoleStore: () => storeMock.current,
}));
vi.mock("../dashboard/DashboardFooter", () => ({
  DashboardFooter: () => null,
}));
vi.mock("@assistant-ui/react", () => ({
  ThreadListPrimitive: {
    Root: ({ children }: { readonly children: ReactNode }) => <div>{children}</div>,
    Items: ({ children }: {
      children: (input: { threadListItem: { id: string } }) => ReactNode;
    }) => <>{(storeMock.current?.projectMembers as ThreadSummary[] ?? [])
      .map((item) => <Fragment key={item.id}>{children({ threadListItem: { id: item.id } })}</Fragment>)}</>,
  },
  ThreadListItemPrimitive: {
    Root: ({ children }: { readonly children: ReactNode }) => <div>{children}</div>,
    Trigger: ({ children, ...rest }: Record<string, unknown>) => <button type="button" {...rest}>{children as never}</button>,
    Title: () => null,
    Archive: () => null,
    Unarchive: () => null,
  },
  useAuiState: () => false,
}));

import { PROJECT_MONTH_COST_BASIS, ProjectPage } from "./ProjectPage";

const web = project("web", "alpha", {
  name: "Web console",
  context: "Stay sharp.",
  conversationCount: 2,
  runningCount: 1,
  monthUsd: 3.12,
});
const first = thread("first", "alpha", { title: "First", projectId: "web" });
const second = thread("second", "alpha", { title: "Second", projectId: "web" });

const createStore = (overrides: Record<string, unknown> = {}) => ({
  agents: [agent("alpha", { label: "Alpha" })],
  closeProject: vi.fn(),
  createThread: vi.fn().mockResolvedValue(first),
  creatingThread: false,
  hasMoreProjectMembers: false,
  loadMoreProjectMembers: vi.fn().mockResolvedValue(undefined),
  openProjectById: vi.fn(),
  projectMembers: [first, second],
  projectMembersError: null,
  projectMembersLoading: false,
  selectionError: null,
  selectionLoading: false,
  unreadThreadIds: new Set<string>(),
  ...overrides,
});

const store = () => storeMock.current as ReturnType<typeof createStore>;
/** What the meta line draws; screen-reader-only wording is checked separately. */
const metaLine = () => {
  const meta = document.querySelector(".project-title-block .project-meta")?.cloneNode(true) as HTMLElement | undefined;
  meta?.querySelectorAll(".sr-only").forEach((node) => node.remove());
  return meta?.textContent;
};

beforeEach(() => {
  storeMock.current = createStore();
});

describe("ProjectPage", () => {
  it("draws the header, meta line and context card", () => {
    render(<ProjectPage project={web} />);

    expect(screen.getByRole("button", { name: "Back to Alpha conversations" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Web console" })).toBeVisible();
    expect(metaLine()).toBe("2 conversations · 1 running · $3.12 this month");
    expect(screen.getByText("Stay sharp.")).toBeVisible();
    expect(screen.getByText("Prepended to every conversation in this project")).toBeVisible();
    expect(screen.getByRole("button", { name: "Open First" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Open Second" })).toBeVisible();
  });

  it("remembers a project branch disclosure on this device and expands it for a selected child", () => {
    const child = { ...second, parentThreadId: first.id };
    storeMock.current = createStore({ projectMembers: [first, child] });
    const firstVisit = render(<ProjectPage project={web} />);
    expect(screen.queryByRole("button", { name: "Open Second" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Expand 1 branch in First" }));
    firstVisit.unmount();
    const nextVisit = render(<ProjectPage project={web} />);
    expect(screen.getByRole("button", { name: "Open Second" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Collapse 1 branch in First" }));
    expect(screen.queryByRole("button", { name: "Open Second" })).toBeNull();
    storeMock.current = createStore({ projectMembers: [first, child], selectedThreadId: child.id });
    nextVisit.rerender(<ProjectPage project={web} />);
    expect(screen.getByRole("button", { name: "Open Second" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Collapse 1 branch in First" }));
  });

  it("shows a parent breadcrumb while a project page lacks its parent row", () => {
    const child = { ...second, parentThreadId: first.id };
    storeMock.current = createStore({ projectMembers: [child], resolveThreadReference: () => first });
    render(<ProjectPage project={web} />);
    expect(screen.getByRole("button", { name: "Open Second, in First" })).toBeVisible();
    expect(screen.getByText("in First")).toBeVisible();
  });

  it("omits the cost segment and its basis without a cost observation", () => {
    render(<ProjectPage project={{ ...web, monthUsd: undefined }} />);
    expect(screen.getByText("2 conversations · 1 running")).toBeVisible();
    expect(document.querySelector(".project-month-cost")).toBeNull();
    expect(screen.queryByText(/Cost basis/u)).toBeNull();
  });

  it.each([
    ["an exact total alone", { monthUsd: 3.12 }, "2 conversations · 1 running · $3.12 this month"],
    ["a measured zero", { monthUsd: 0 }, "2 conversations · 1 running · $0.00 this month"],
    ["an unknown total with nothing priced", { monthUsd: null }, "2 conversations · 1 running · cost unknown this month"],
    ["an unknown total with its priced part", { monthUsd: null, monthKnownUsd: 3 }, "2 conversations · 1 running · $3.00+ this month", "at least $3.00 this month, some cost unknown"],
    ["a zero priced part", { monthUsd: null, monthKnownUsd: 0 }, "2 conversations · 1 running · cost unknown this month"],
    ["the stale-browser unknown marker", { monthUsd: undefined, monthCostUnknown: true as const, monthKnownUsd: 0.5 }, "2 conversations · 1 running · $0.50+ this month", "at least $0.50 this month, some cost unknown"],
  ])("states the month's cost as one statement: %s", (_label, cost, text, spoken?: string) => {
    render(<ProjectPage project={{ ...web, ...cost }} />);
    expect(metaLine()).toBe(text);
    // A floor's "+" is never announced bare: assistive technology hears "at least".
    if (spoken === undefined) expect(document.querySelector(".project-month-cost .sr-only")).toBeNull();
    else {
      expect(screen.getByText(spoken)).toHaveClass("sr-only");
      expect(screen.getByText(text.split(" · ").at(-1)!)).toHaveAttribute("aria-hidden", "true");
    }
    // The priced part never appears as a second, competing line.
    expect(screen.queryByText(/Known cost/u)).toBeNull();
    const statement = document.querySelector(".project-month-cost");
    expect(statement).toHaveAttribute("title", PROJECT_MONTH_COST_BASIS);
    // A bound Telegram topic counts as a conversation but has no priced history here.
    expect(PROJECT_MONTH_COST_BASIS).toMatch(/^Active member conversations .*background jobs.*UTC month.*Telegram topics are not included\.$/u);
    expect(screen.getByText(`Cost basis: ${PROJECT_MONTH_COST_BASIS}`)).toHaveClass("sr-only");
  });

  it("names an empty context instead of claiming one", () => {
    render(<ProjectPage project={{ ...web, context: "  " }} />);
    expect(screen.getByText("No context yet.")).toBeVisible();
  });

  it("walks back to the agent conversations", () => {
    render(<ProjectPage project={web} />);
    fireEvent.click(screen.getByRole("button", { name: "Back to Alpha conversations" }));
    expect(store().closeProject).toHaveBeenCalled();
  });

  it("opens the settings sheet in edit mode", () => {
    const seen: Event[] = [];
    const listener = (event: Event): void => { seen.push(event); };
    window.addEventListener("mono-agent:project-settings", listener);
    try {
      render(<ProjectPage project={web} />);
      fireEvent.click(screen.getByRole("button", { name: "Project settings" }));
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      expect(seen.map((event) => (event as CustomEvent).detail)).toEqual([
        { mode: "edit", projectId: "web" },
        { mode: "edit", projectId: "web" },
      ]);
    } finally {
      window.removeEventListener("mono-agent:project-settings", listener);
    }
  });

  it("creates a member conversation and navigates to it", async () => {
    const onNavigate = vi.fn();
    render(<ProjectPage project={web} onNavigate={onNavigate} />);
    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    expect(store().createThread).toHaveBeenCalledWith("web");
    await waitFor(() => expect(onNavigate).toHaveBeenCalled());
  });

  it("pages older members and retries a failed page", () => {
    storeMock.current = createStore({ hasMoreProjectMembers: true });
    render(<ProjectPage project={web} />);
    fireEvent.click(screen.getByRole("button", { name: "Load older conversations" }));
    expect(store().loadMoreProjectMembers).toHaveBeenCalled();

    storeMock.current = createStore({ projectMembers: [], projectMembersError: "offline" });
    render(<ProjectPage project={web} />);
    fireEvent.click(screen.getByRole("button", { name: "Retry conversations" }));
    expect(store().openProjectById).toHaveBeenCalledWith("web");
  });

  it("names a mirrored Telegram topic without offering its history", () => {
    const external = { id: "ext-1", channel: "telegram" as const, label: "Trips › Flights", state: "open" as const, projectId: "web", lastSeenAt: "2026-09-28T09:00:00.000Z" };
    render(<ProjectPage project={{ ...web, external }} />);
    const row = screen.getByRole("group", { name: "Telegram topic Trips › Flights" });
    expect(row).toHaveTextContent("Trips › Flights");
    expect(row).toHaveTextContent("Telegram · history not viewable here");
    expect(row.querySelector("button, a")).toBeNull();
    expect(row).not.toHaveTextContent("Telegram topic gone");
  });

  it("shows closed and gone Telegram topics honestly", () => {
    const external = { id: "ext-1", channel: "telegram" as const, label: "Trips › Flights", state: "gone" as const, projectId: "web", lastSeenAt: "2026-09-28T09:00:00.000Z" };
    const { rerender } = render(<ProjectPage project={{ ...web, external }} />);
    expect(screen.getByText("Telegram topic gone")).toBeVisible();
    rerender(<ProjectPage project={{ ...web, external: { ...external, state: "closed" } }} />);
    expect(screen.getByText("Closed in Telegram")).toBeVisible();
  });

  it("counts the Telegram topic as a conversation and never claims the project is empty", () => {
    storeMock.current = createStore({ projectMembers: [] });
    const external = { id: "ext-1", channel: "telegram" as const, label: "Trips › Flights", state: "open" as const, projectId: "web", lastSeenAt: "2026-09-28T09:00:00.000Z" };
    render(<ProjectPage project={{ ...web, conversationCount: 0, runningCount: 0, monthUsd: undefined, external }} />);
    expect(screen.getByText("1 conversation · 0 running")).toBeVisible();
    expect(screen.queryByText("No conversations yet")).toBeNull();
    expect(screen.getByRole("group", { name: "Telegram topic Trips › Flights" })).toBeVisible();
  });

  it("renders no Telegram row for an ordinary project", () => {
    render(<ProjectPage project={web} />);
    expect(screen.queryByRole("group", { name: /Telegram topic/u })).toBeNull();
  });

  it("says loading and empty instead of claiming either", () => {
    storeMock.current = createStore({ projectMembers: [], projectMembersLoading: true });
    render(<ProjectPage project={web} />);
    expect(screen.getByText("Loading conversations…")).toBeVisible();

    storeMock.current = createStore({ projectMembers: [] });
    render(<ProjectPage project={web} />);
    expect(screen.getByText("No conversations yet")).toBeVisible();
  });
});

it("resolves row tags at the list owner and limits chips to three plus the remainder", () => {
  const tags = Array.from({ length: 5 }, (_, index) => ({ id: `tag-${String(index)}`, sourceId: "alpha", name: `status ${String(index)}`, color: "green", revision: 1 }));
  storeMock.current = createStore({ tagsByAgent: { alpha: tags }, projectMembers: [{ ...first, tagIds: [...tags.map((tag) => tag.id), "unknown"] }] });
  render(<ProjectPage project={web} />);
  expect(screen.getByText("status 0")).toBeVisible();
  expect(screen.getByText("status 2")).toBeVisible();
  expect(screen.queryByText("status 3")).toBeNull();
  expect(screen.getByLabelText("2 more tags")).toHaveTextContent("+2");
});
