# Dependency Graph

The graph at `/dependency-graph` shows agents, the tools they call, and
the agents they invoke — built only from the telemetry stream
(`src/lib/dependency-graph.ts`). No graph library is used: layout and
rendering are hand-rolled SVG in
`src/components/dependency-graph-view.tsx`. The graph is small (agents
+ tools from one in-memory stream) and the layout is a fixed layered
layout, not a force simulation; a library would buy nothing the SVG
cannot do.

## What counts as an edge

| Edge | Evidence required |
| --- | --- |
| Agent → tool ("uses-tool") | The agent posted a `tool.invocation` or `tool.decision` event naming that tool. Counted, with first/last seen and the example event type. |
| Agent → agent ("handoff") | The telemetry shows one agent invoking, delegating to, or handing off to another (shapes below). Counted, with first/last seen and the example event type. |

## Handoff evidence shapes

The caller is always `payload.agentId` or `payload.agent.id`. A
handoff is recognized in these cases only:

1. An event whose `eventType` is one of `agent.handoff`,
   `agent.delegation`, `agent.delegate`, `agent.invoke`,
   `agent.invoked`, `agent.call`, `agent.called`, `agent.spawn`,
   `agent.transfer`, e.g.
   `{ eventType: "agent.handoff", payload: { agentId: "a", targetAgentId: "b" } }`.
2. A `tool.invocation` / `tool.decision` event whose tool name is an
   agent-invocation tool (`agent.invoke`, `agent.call`,
   `agent.delegate`, `agent.delegation`, `agent.handoff`,
   `agent.transfer`, `delegate`, `handoff`, `invoke_agent`,
   `call_agent`, `invoke-agent`, `call-agent`, `spawn_agent`) and
   whose payload names the target agent in one of `targetAgentId`,
   `calledAgentId`, `delegateTo`, `handoffTo`, `invokedAgentId`,
   `targetAgent`, `calleeAgentId`, `invokedAgent` (a string, or an
   object with an `id`).
3. The same tool-name case with the target in `payload.target` or
   `payload.tool.target`: accepted ONLY when the string exactly
   matches an agent id already known from the stream or the agent
   registry, because a bare target string is otherwise a tool target
   (a URL, a path), not an agent.

A handoff to the caller itself is dropped, not drawn as a self-loop.

## What does NOT count as an edge

- **Shared tool use.** Two agents calling the same tool share one tool
  node, with one uses-tool edge each. No agent-to-agent edge is drawn.
  This is the point of the graph: shared tools are shown as shared
  tool nodes, not as dependencies between the agents.
- **Co-occurrence in a time window, a shared target, or a shared
  session id.** None of those is an invocation.
- **Tool → tool.** No telemetry event names a callee tool, so no
  tool-to-tool edge is ever drawn. The free-model proposal in
  `~/workspace/aagate-openrouter-10-improvements-2026-11-28.md`
  item #10 (cytoscape.js, "http.fetch → json.parse → eval as
  highest-weight path (weight 0.87)") was not followed: the chain and
  the weight were never measured, and a tool-to-tool edge would be
  invented.

## Blast radius

Everything reachable downstream of an agent by following directed
edges: agents it invokes (transitively) and the tools those agents
call. It answers "what breaks if I quarantine this agent?" Cycles
terminate the walk — a visited node is never visited twice — so an
A → B → A loop ends after two visits. Tools are sinks (they have no
outgoing edges), so a blast radius through a tool stops at the tool.
The selected agent's detail panel carries the quarantine action
(the existing `quarantineAgentAction`, same as the agent detail page).

## Node status

Live, not invented: risk score and status come from the
telemetry-derived agent store, quarantine state from the kill switch
store, baseline state and drift counts from the baseline profiler,
and active prompt-injection flag counts from the prompt-injection
scan. An agent with no enrichment source reports null / zero for
that field, never a guessed value.

## API

`GET /api/dependency-graph` returns the graph JSON — the single
source of truth for the page and any future consumer. `?agentId=<id>`
also includes the blast radius downstream of that agent (404 when the
agent has no node in the graph).

## Persistence limits

Telemetry, and therefore the graph, lives in memory on `globalThis`
for the lifetime of the server process. A restart loses the telemetry
and the graph rebuilds from nothing as events arrive. The page
server-renders the full node and edge tables, so it is never blank:
with no telemetry it says so, and with JavaScript off the tables
still carry the whole graph.
