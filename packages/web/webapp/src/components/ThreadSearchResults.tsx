import { Fragment, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { useConsoleStore } from "../console-store";
import {
  highlightSegments,
  highlightTitle,
  type HighlightSegment,
  type ThreadSearchState,
} from "../thread-search";
import type { AgentSummary, CatalogModel, ProjectSummary, ThreadSearchHit, ThreadSummary } from "../types";
import { threadProjectLabel } from "./dashboard/dashboard-model";
import { Icon } from "./Icon";
import { ProjectTag } from "./project/ProjectTag";
import { flattenCatalogModels, resolveThreadRoute } from "./route-label";
import { RouteBadge } from "./RouteBadge";
import { relativeTime } from "./time";

function Highlighted({ segments }: { readonly segments: readonly HighlightSegment[] }) {
  return (
    <>
      {segments.map((segment, index) => (
        <Fragment key={index}>
          {segment.match ? <mark>{segment.text}</mark> : segment.text}
        </Fragment>
      ))}
    </>
  );
}

function SearchHit({
  hit,
  query,
  agent,
  catalogModels,
  currentThread,
  parentTitle,
  projectsByAgent,
  onSelect,
  highlightSelected,
}: {
  readonly hit: ThreadSearchHit;
  readonly query: string;
  readonly currentThread?: ThreadSummary;
  readonly parentTitle?: string;
  /** The hit's OWN agent match; null when discovery no longer lists it. */
  readonly agent: AgentSummary | null;
  readonly catalogModels: Readonly<Record<string, readonly CatalogModel[]>> | undefined;
  readonly projectsByAgent: Readonly<Record<string, readonly ProjectSummary[]>>;
  readonly onSelect?: () => void;
  readonly highlightSelected: boolean;
}) {
  const { selectThread, selectedThreadId } = useConsoleStore();
  const { thread } = hit;
  const parent = thread.parentThreadId ? parentTitle ?? "parent conversation" : undefined;
  const active = highlightSelected && thread.id === selectedThreadId;
  // Search replaces the list, so its hits carry the same current-settings
  // badge the rows they stand in for draw.
  const route = resolveThreadRoute(currentThread !== undefined && currentThread.revision >= thread.revision ? currentThread : thread, agent, catalogModels);
  // Search still reads every conversation of the agent, project members
  // included -- so a hit says which project it was found in.
  const project = threadProjectLabel(currentThread ?? thread, projectsByAgent);
  return (
    <button
      type="button"
      className={`thread-search-hit${active ? " is-active" : ""}`}
      aria-label={`Open ${thread.title}${parent ? `, in ${parent}` : ""}${project ? `, in project ${project.name}` : ""}`}
      onClick={() => {
        selectThread(thread.id);
        onSelect?.();
      }}
    >
      <span className="thread-title-line">
        <span className="thread-title">
          <Highlighted segments={highlightTitle(thread.title, query)} />
        </span>
        {thread.trigger && (
          <span className="trigger-badge">{thread.trigger.kind}</span>
        )}
        <time dateTime={thread.updatedAt}>{relativeTime(thread.updatedAt)}</time>
      </span>
      {parent && <span className="branch-breadcrumb">in {parent}</span>}
      <span className="thread-preview">
        {project !== undefined && <ProjectTag name={project.name} color={project.color} />}
        <span className="thread-preview-text">
          {hit.snippet === undefined
            ? hit.titleMatch
              ? "Matched the title"
              : thread.lastMessagePreview || "No matching message text"
            : <Highlighted segments={highlightSegments(hit.snippet)} />}
        </span>
        {hit.messageMatches > 1 && (
          <span className="thread-search-count">{`${String(hit.messageMatches)} matches`}</span>
        )}
        <RouteBadge
          modelShort={route.modelShort}
          effortShort={route.effortShort}
          effortSignal={route.effortSignal}
          label={route.label}
          title={route.title}
        />
      </span>
    </button>
  );
}

/**
 * Search results replace the conversation list while a query is active. They
 * come from the server rather than the loaded page, so a conversation the
 * sidebar has never fetched still shows up — and archived ones get their own
 * group instead of being hidden behind the archive toggle.
 */
export function ThreadSearchResults({
  query,
  search,
  onSelect,
  highlightSelected = true,
}: {
  readonly query: string;
  readonly search: ThreadSearchState;
  readonly onSelect?: () => void;
  /**
   * Whether the selected conversation is marked here. The phone Dashboard is
   * the whole screen and the conversation it would be pointing at is not on
   * it, so the mark is withheld -- the store's selection is untouched, exactly
   * as it is for the ordinary rows this list replaces.
   */
  readonly highlightSelected?: boolean;
}) {
  const { agents, threads, catalogByProvider, projectsByAgent, selectedAgentId } = useConsoleStore();
  const currentById = useMemo(() => new Map(threads.map((thread) => [thread.id, thread])), [threads]);
  // A search spans unloaded pages. Resolve each missing title only once per
  // hit set, serially, discarding the transcript and aborting on query change.
  const [titles, setTitles] = useState(new Map<string, string>());
  useEffect(() => {
    const request = new AbortController();
    const missing = new Set(search.hits.flatMap(({ thread }) => thread.parentThreadId && !currentById.has(thread.parentThreadId)
      ? [thread.parentThreadId] : []));
    void (async () => {
      for (const id of missing) {
        const result = await api.thread(id, request.signal).catch(() => undefined);
        if (request.signal.aborted) return;
        if (result) setTitles(current => new Map(current).set(id, result.thread.title));
      }
    })();
    return () => request.abort();
  }, [currentById, search.hits]);
  const parentTitle = (id?: string) => id ? currentById.get(id)?.title ?? titles.get(id) : undefined;
  const agentBySourceId = useMemo(
    () => new Map(agents.map((agent) => [agent.sourceId, agent])),
    [agents],
  );
  const catalogModels = useMemo(
    () => flattenCatalogModels(catalogByProvider),
    [catalogByProvider],
  );
  const active = search.hits.filter((hit) => hit.thread.archivedAt === null);
  const archived = search.hits.filter((hit) => hit.thread.archivedAt !== null);

  if (search.status === "error") {
    return (
      <div className="thread-list-empty" role="alert">
        <Icon name="search" size={19} />
        <span>Search is unavailable right now</span>
      </div>
    );
  }
  if (search.hits.length === 0) {
    return (
      <div className="thread-list-empty">
        <Icon name="search" size={19} />
        <span>
          {search.status === "loading" ? "Searching…" : "No matching conversations"}
        </span>
      </div>
    );
  }
  return (
    <div className="thread-search-results" aria-busy={search.status === "loading"}>
      {active.length > 0 && (
        <section>
          <h2 className="thread-search-group">Conversations</h2>
          {active.map((hit) => (
            <SearchHit
              key={hit.thread.id}
              hit={hit}
              query={query}
              agent={agentBySourceId.get(hit.thread.sourceId) ?? null}
              currentThread={currentById.get(hit.thread.id)}
              parentTitle={parentTitle(hit.thread.parentThreadId)}
              catalogModels={hit.thread.sourceId === selectedAgentId ? catalogModels : undefined}
              projectsByAgent={projectsByAgent}
              onSelect={onSelect}
              highlightSelected={highlightSelected}
            />
          ))}
        </section>
      )}
      {archived.length > 0 && (
        <section>
          <h2 className="thread-search-group">Archived</h2>
          {archived.map((hit) => (
            <SearchHit
              key={hit.thread.id}
              hit={hit}
              query={query}
              agent={agentBySourceId.get(hit.thread.sourceId) ?? null}
              currentThread={currentById.get(hit.thread.id)}
              parentTitle={parentTitle(hit.thread.parentThreadId)}
              catalogModels={hit.thread.sourceId === selectedAgentId ? catalogModels : undefined}
              projectsByAgent={projectsByAgent}
              onSelect={onSelect}
              highlightSelected={highlightSelected}
            />
          ))}
        </section>
      )}
      {search.truncated && (
        <p className="thread-search-truncated">
          Showing the closest matches. Add a word to narrow the search.
        </p>
      )}
    </div>
  );
}
