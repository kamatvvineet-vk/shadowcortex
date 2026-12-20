# Event format

Defined in [`src/core/events.ts`](../src/core/events.ts). A source adapter's only job is to produce a `Trace`.

```ts
interface Trace {
  arch: string;        // free-form label: 'orch', 'leaderless', 'claude-code', ...
  agents: Agent[];     // id = index into this array
  events: SwarmEvent[];// sorted by t (ms from trace start)
  endT: number;
  groups: string[];    // names for Agent.team
}
interface Agent { id; role; team; parent; born; depth; name?; model? }  // model: true marks a shared model node (role 'tool'); calls to it don't end a retry streak
```

| Event | Fields | Meaning |
|---|---|---|
| `join` | `a` | agent appeared without a parent (root, peer, shared-memory node) |
| `spawn` | `a`, `b` | agent `a` created agent `b` |
| `msg` | `a`, `b`, `kind`, `tok`, `task?` | information moved from `a` to `b`; `tok` = tokens carried |
| `read` | `a`, `res`, `tok` | `a` consumed an external resource (file, URL, tool output) |
| `retire` | `a` | `a` finished |

Analyzers add `anom` events (`runaway`, `seizure`, `stalled`, `duplicate`) to the timeline.

## Conventions the analyzers rely on

- `msg.kind === 'delegate'` means work was handed over. The stall and runaway detectors use this.
- `msg.kind === 'take'` with a `task` id means a task was claimed. The duplicate-work detector uses this.
- `role` should be stable and meaningful (`'coder'`, `'reviewer'`, `'subagent:Explore'`, …). Habit signatures are built from roles.
- Shared memory (blackboards, shared files) can be modelled as agents with `role: 'board'`, `team: -2`.

## Mapping real sources (planned)

| Real-world concept | Event |
|---|---|
| Subagent / Task tool call starts | `spawn` (parent session → subagent) |
| Prompt to a subagent / its final result | `msg` `delegate` / `report` |
| Tool call reading a file or URL | `read` |
| Retry of the same failing tool call | repeated `msg` on one pair (seizure detector) |
| OpenTelemetry span with `gen_ai.*` attributes | agent (span) + `msg` (parent ↔ child span) |
