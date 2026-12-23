# Arnold: Decisions

Why the code looks the way it does. Every entry is a choice that was made
deliberately, with the alternative that was rejected, because the next person to
read this code (including a future you) will otherwise reasonably assume it was
an accident.

Ordered roughly by how expensive it would be to get wrong.

Phase numbers in entries 1 to 26 are the numbering that was current when they
were written. The roadmap was renumbered in build order on 2026-10-02; the table
in entry 27 translates.

---

## 1. Prompts stay in the target repo

A manifest points at `.claude/commands/<id>.md` or `.claude/agents/<id>.md` in a
checked-out repo. Arnold owns only the metadata those files do not carry: tool
policy, budget, write scope, execution mode, artifact globs.

**Rejected:** copying prompt bodies into Arnold. It would mean maintaining two
copies of every agent and reconciling them forever.

**Consequence:** editing a command in the target repo changes what the console
runs, immediately, with no deploy. That is the intended property. It also means
Arnold must reproduce the argument substitution the prompts expect (see 4).

## 2. Every agent's declared scope was a lie, and that is the whole point

Every agent in the reference registry started at
`scopeEnforcement: "prompt-only"`. Command files carry no `tools:` frontmatter at
all. The two subagents declare `tools: Read, Grep, Glob, Bash` with completely
unrestricted `Bash`. One agent's prompt says "You have no write tools" and
nothing whatsoever enforced that.

Turning those sentences into manifest allow-lists plus a credential policy is
Arnold's core value. Not the UI, not the run history: the enforcement.

`scopeEnforcement` is therefore a **to-do list, not a description**. It is shown
in the UI as a warning state at `prompt-only`, and a bare `Bash` in an
allow-list means the declared write scope is still fiction.

## 3. Write scope is enforced twice, and `mainBookkeeping` is orthogonal

Two independent mechanisms: `canUseTool` refuses the tool call, and the executor
does not mount the credential. Either alone is one bug away from a surprise push.

`mainBookkeeping` is a separate grant rather than a tier, because two agents sit
at different write scopes (`artifacts` and `draft-pr`) yet both commit their own
state files straight to the default branch. A flat "the deploy key cannot push to
the default branch" rule would make both unrunnable. The grant carries path
globs, and Arnold, not the agent, commits and pushes the files that match (#37).

**Global denials, at every scope:** no writes under `.claude/` (the executor
mounts a real checkout, so an agent editing it would be rewriting the registry
source that defines its own permissions), `.env*`, CI config, release config.

## 4. Prompt slots are not uniform, and getting one wrong fails silently

Three different forms exist in real prompts, and all three must work:

- positional: `$1`, `${1:-main}`, `${1:-120}`
- a **literal token**: one command reads the PR number as `<PR>`, not `$1`
- **nothing at all**: subagents have no argument hints, because their caller
  hands them context in prose. Running one directly means rebuilding that block,
  which is what a manifest's `contextTemplate` is for.

A prompt whose `<PR>` token never got substituted still runs. It just analyses
the wrong PR, confidently. That class of bug is invisible without a test, which
is why `pnpm smoke` renders every registered agent's prompt against a real
checkout and asserts nothing is left unsubstituted.

## 5. Per-run git workspace, from the data model

A bare mirror per repo plus a `git worktree` per run. Mutating agents are first
class from day one, not a deferred exception.

**Rejected:** read-only agents first, with mutation bolted on later. Also
rejected: observing agents that run elsewhere and only ingesting their artifacts.

**Why worktrees:** one agent creates a branch per work order while another
reasons about which files open branches have touched. Two runs sharing one
checkout would corrupt both. A dirty worktree is marked dirty and destroyed,
never reused.

## 6. Paths resolve against the repo root, never the cwd

The cwd differs per entry point: `apps/web` for `pnpm dev`, `packages/core` for
the seed script, the repo root for a worker. A relative default therefore
resolved somewhere different in each case, and the dev-server case was actively
harmful: it would have put a bare mirror and a full worktree checkout of the
target repo _inside the Next app directory_, where the file watcher would try to
compile all of it.

Workspaces now default outside the repo entirely (`<tmpdir>/arnold-workspaces`).
See `packages/core/src/paths.ts`.

## 7. Reason-code vocabularies stay per agent

Two agents in the reference registry emit different words for a similar idea:
one says `too-large-to-split`, the other `too-large`. Merging them into a shared
enum would split one concept across two labels in every chart, or silently
relabel one agent's output as the other's.

Each manifest keeps its own `reasonCodes` list. Charts group per agent.

## 8. Some agents only announce failure

One agent prints `REJECT: <code>` when it refuses and otherwise just returns its
work product. With a naive report parser, every _successful_ run recorded as
`unparsed` and the reject rate read as 100%.

Hence `fallbackOutcome` on the report outcome spec: a non-match on a successful
run is the accepted path, but only when a manifest explicitly says so. Without
one, a non-match still records `unparsed`, which is styled to look wrong.

## 9. A harness is not the same as its worker

One registry entry is the read-only per-batch worker of a fan-out script, not a
whole scan. The script owns the report file, the daily budget across batches, and
the ticket filing. Registering only the worker puts the console one level below
the button an operator wants to press.

So the registry models a `harness` kind whose run is a parent with one child run
per batch, and the worker is registered `invocable: "child"` — visible in the
registry and in cost breakdowns, with no Run button.

## 10. Execution mode is declared, not assumed

`unattended | needs-human | needs-local-session`, plus `unattendedIfArgs` so an
agent that normally needs a local browser becomes headless once an argument
removes that dependency.

**Rejected:** a full approval and resume channel up front (that is Phase 4), and
also merely documenting the limitation. An agent that cannot run headless should
be _visible and explained_ in the console, not absent and not silently broken.

## 11. Server Components call the query layer directly

They used to `fetch()` Arnold's own HTTP routes over localhost. The server asking
itself, over TCP, for data it can already read: four extra round trips per render,
an origin guessed from request headers, and in dev it serialised badly against
on-demand route compilation. One page was taking 17 seconds.

The HTTP routes remain what they should be: the interface for the browser and for
anything outside the process.

## 12. Some HeroUI components must be client components

HeroUI components that introspect their own children cannot receive children
created in a Server Component. `Tooltip` does
`if (!isValidElement(children)) trigger = jsx("p", {...})`, which wraps a chip's
`div` in a `p` — invalid HTML and a hydration error. `Table` uses React Aria's
collection builder and throws `Unknown element <[object Object]> in collection`.

Neither fails at compile time, so `scripts/check-rsc-boundaries.mjs` fails the
build on the combination and `pnpm build` runs it first.

## 13. Tailwind must be told to scan HeroUI's theme

Three compounding causes, all silent, all needed fixing together:

1. Tailwind 4 excludes `node_modules` from content detection. Only an explicit
   `@source` opts a path back in, so content globs pointing there did nothing.
2. Under pnpm, a transitive dependency lives only under
   `node_modules/.pnpm/<name>@<version>_<hash>/`, so `./node_modules/@heroui/theme`
   matched nothing. `@heroui/theme` is therefore an **explicit dependency** of
   the web app purely so pnpm symlinks it somewhere with a stable path. Do not
   remove it because nothing imports it: Tailwind reads it.
3. 50 of its 55 dist files are `.mjs`, which a `{js,ts,jsx,tsx}` glob misses.

**Symptom when this regresses:** utilities that appear nowhere in Arnold's own
source silently vanish. The first casualty was `Modal`'s wrapper losing its
height utility, so the panel sized to its content, the footer landed 341px below
the fold with nothing scrollable, and the primary action could not be clicked on
any screen under 1080p. Nothing errored. The button was simply out of reach.

The modal also carries redundant height classes from Arnold's own source, so the
operator's primary action does not depend on one generated utility.

## 14. SQLite accommodations to undo at Phase 1

Marked `JSON-TEXT` in the schema. SQLite has no enums, so status, scope and mode
columns are `String` with the union types living in `packages/core/src/agents.ts`
and narrowed at the DTO boundary. SQLite has no array or json scalar, so
structured columns are `String` holding JSON, read through the helpers in
`json.ts` and never with a bare `JSON.parse` at the call site.

Everything else, including the run tree and the per-scope ledger, is already the
Postgres shape.

## 15. Verify UI bugs by driving a browser, not by reading code

Recorded because it cost real time. Three rounds of plausible static diagnosis of
"nothing happens when I click Run" were all wrong. The actual cause was geometry
(see 13) — invisible in code review, obvious in one measurement.

For any "nothing happens in the UI" report: build a fixture-data preview route,
drive it with Playwright, measure element geometry and network calls, and only
then theorise.

## 16. A repo with runs is archived, never deleted

`Run.repoId` is optional, so Prisma's default referential action for the relation
is `SetNull`. Deleting a `Repo` therefore does not fail on its runs — it silently
nulls out the column, and every one of those runs loses the repo it ran against.
That is precisely the provenance the Notary exists to record, discarded by an
operator who thought they were tidying up a list.

So removal is two operations, not one:

| Operation | What survives                                        | When it is offered         |
| --------- | ---------------------------------------------------- | -------------------------- |
| Archive   | Everything. The repo leaves the switcher only.       | Always, and reversible.    |
| Delete    | Nothing to lose: refused while any run refers to it. | Only when `runCount` is 0. |

`planRepoRemoval` computes the counts before the dialog opens, so the operator
reads the consequence rather than discovering it. Core enforces the rule and the
API defaults `mode` to `archive`, so a caller that forgets the parameter cannot
destroy history by omission.

The plan alone is not the guard. It is computed for a dialog, so by the time the
button is pressed it is seconds old and dispatch may have created a run in the
gap. Three layers, because the failure is silent and unrecoverable — a detached
run cannot be re-attached, only guessed at:

1. The preflight plan, which is what the operator reads.
2. A re-read of the count inside the `deleteRepo` transaction.
3. `Run.repo` declared `onDelete: Restrict`, so the database refuses even if both
   checks above were raced. The resulting `P2003` is translated into the same
   operator-facing message as a blocked delete.

Archiving is enforced in the same place runs begin, not only in the UI that stops
offering the repo: `dispatchRun` rejects a repo with a non-null `archivedAt`.
A schedule, a direct `POST /api/runs`, or any later executor never sees the
switcher, so the refusal has to live at the boundary every dispatch crosses.

The same reasoning is why the slug is immutable after creation. Manifests name
their repo by slug and `registry/<slug>/` is a real directory; a rename in the
console would orphan every manifest pointing at it and leave the directory
behind, with nothing failing loudly enough to notice.

## 17. The repo selection is a view, not a permission

The switcher writes `?repo=<slug>` and an `arnold.repo` cookie. Both are read
back by `lib/repoSelection.ts`, URL first, and neither is trusted: a slug that no
longer resolves to an active repo falls back to "all repos" and says so, because
a cookie outliving a reseed should not render an empty console with no
explanation.

It is deliberately _only_ a view. Every trigger names its repo explicitly in the
request body, and the Dispatcher reads that, never the cookie. A stale or forged
cookie can therefore change what an operator is looking at and can never change
where a run happens — which is why the cookie is `httpOnly: false` and carries no
integrity protection. If the selection ever starts feeding the dispatch path,
that reasoning is void and it needs signing.

Two sources rather than one because they answer different questions. The URL
makes a repo-scoped view linkable, matching how the run status filter already
behaves. The cookie makes the choice survive navigating to a page that was linked
without the param. The root layout can only see the cookie — layouts are not
given search params — so `RepoSwitcher` reconciles the two on the client, which
is the one place both are visible.

The reconciliation is **one function in `lib/repoSelectionRule.ts`**, applied by
the server page and the client switcher, and the module deliberately imports
nothing server-only so both can. Two copies drifted apart the first time: the
page treated an unknown `?repo=` slug as authoritative and fell back to all
repos, while the switcher ignored it and displayed the cookie — so a stale shared
link listed every repo while the control claimed one was selected. A control that
misreports the scope is worse than no control.

An explicit slug that cannot be honoured therefore resolves to "all repos" and
says so; it never silently reverts to whatever this browser remembers. For the
same reason the nav carries `?repo=` across links: a bare destination path would
re-resolve from the cookie, turning a shared scoped link into a different repo on
the first click. Only `repo` travels — a status filter means nothing on a screen
that has none.

## 18. Never name an App Router folder with a leading underscore

`/api/repos/_probe` and `/api/repos/_selection` were the first attempt at keeping
these endpoints out of the `[repoSlug]` namespace, where a repo slug could shadow
them. Next treats an underscore-prefixed folder as a **private folder** and opts
it, and every subfolder, out of routing entirely.

The failure is quiet and misleading. `POST /api/repos/_probe` did not 404: it fell
through to the dynamic sibling `[repoSlug]/route.ts` with `repoSlug` bound to
`"_probe"`, which has no `POST` export, so it returned **405 Method Not Allowed**.
A method error for a route that exists, on a path that does not.

Both now live as siblings of `/api/repos` — `/api/repo-probe` and
`/api/repo-selection` — which cannot collide with a slug at all.

## 19. Changing a repo's clone source throws away its mirror

The bare mirror is cloned once and keyed by slug, and `ensureMirror` refreshes an
existing one by fetching _its own_ origin. So editing a repo's `localPath` or
`remoteUrl` used to be recorded and then ignored: the row named the new source
while every subsequent run kept executing the old one.

That is the worst shape a bug can take here. Nothing errors, runs keep succeeding,
artifacts keep being collected — against code nobody pointed at, with a
provenance record that names the wrong source.

So a source change calls `discardRepoWorkspaces`, which removes the mirror and
every worktree derived from it, on disk and in the database, and the next lease
re-clones. It refuses while any workspace is leased, and the discard happens
_before_ the row is written: if the mirror cannot be rebuilt now, the edit must
not land either, or the row and the disk disagree again in the other direction.

Name and branch edits do not trigger it. Only the two fields that decide where
the code comes from.

## 20. The tracker is a binding, not a branch in the prompt

`prompts/work-queue.md` carried 24 lines of Atlassian REST — basic-auth assembly,
transition-id resolution by name, the agile sprint endpoint — and
`prompts/plan-week.md` carried JQL and `getJiraIssue`. Both were unconditional.
A repo without a Jira account could not run either agent, and the only escape was
`WORK_QUEUE_NO_JIRA=1`, an env var that skipped the whole section.

That is the wrong seam. **The discipline of keeping a board in step is identical
on any tracker; the calls that carry it out never are.** Which state a ticket
should be in, recomputed from all the sibling orders that share it; when to move
it; that a failed board write must never park an order — none of that is
Atlassian-specific, and all of it was tangled with prose that is.

So the prompts keep the discipline and the mechanics arrive through
`registry/trackers/`, exactly as `registry/ledtraad/doc-drift.ts` supplies
measurements to a repo-agnostic auditing prompt. Three bindings:

| Binding         | Cost                                  | For                                     |
| --------------- | ------------------------------------- | --------------------------------------- |
| `githubTracker` | none — `gh` is already authenticated  | any repo with a PR flow                 |
| `noTracker`     | none — `queue.jsonl` is the board     | a single-committer repo, e.g. ledtraad  |
| `jiraTracker`   | four secrets and an HTTP client grant | a repo that actually has a Jira project |

**Rejected: an `if` in the prompt.** Three trackers described inline is three
sets of instructions the model must skip past, in a file already long enough to
be a cost line. It also makes the wrong thing easy — a fourth tracker means
editing the prompt every repo shares.

**Rejected: Linear or a self-hosted Forgejo as the free option.** Linear's free
tier caps at 250 issues and adds a SaaS dependency; Forgejo is real ops for one
person. GitHub Issues wins on one fact that outweighs the feature comparison:
`work-queue` already shells `gh pr create` and `gh pr view`, so issues need no
new credential, no new env var, and no MCP server.

**"No tracker" is a declaration, not a skipped section.** A binding that says so
tells the agent _why_, which stops it hunting for a board, and lets the report
omit the tracker section rather than print an empty one. `queue.jsonl` already
records status, attempts and the PR URL per order — that is everything a board
would have shown.

### What a binding has to supply, and why each field exists

Two prose blocks (`trackerSync`, `trackerQuery`) were the obvious part. The rest
are the places a tracker leaks out of prose, found by rendering the prompts
against all three bindings — and, for the last three, by review of the first
version of this change:

- `branchGlob` — the hot-file set is built from unmerged branches matching
  `PROJ-*`. On GitHub that is `issue-*`; too narrow and an in-flight branch is
  missed, which is how two orders collide on one file.
- `ticketExample` — `plan-week` writes a `queue.jsonl` example. An example in the
  wrong shape gets copied faithfully into a real queue.
- `branchExample` — the same ticket as a branch-safe word, for the example's
  `branch` and `order_file`. On Jira the two are identical, which is how the
  first version got away with one field: it rendered GitHub branches as
  `#482-<slug>`, where `#` starts a comment in an unquoted `git checkout` and
  the branch also fails `issue-*`.
- `mcpServers` — `["atlassian"]` hardcoded next to a GitHub binding pre-flights a
  server the run will never call, failing it before it starts.
- `syncAllowedTools` — this one closed a real bug rather than anticipating one.
  `work-queue`'s allow-list is `git`, `gh pr`, and the project's checks: nothing
  that can reach a network API. At `scopeEnforcement: "manifest"` its Jira POSTs
  were refused by the very policy the prompt was written against, so every board
  update would have failed as a tool denial and been logged as a tracker outage.
  The Jira binding grants `Bash(curl -sS *)` — broad as a pattern, because
  pinning it to a host and header shape breaks the moment an argument is
  reordered.
- `queryAllowedTools` — the same gap on the planner's side: `plan-week` got the
  binding's MCP servers but not the `gh issue list` / `gh issue view` its GitHub
  query block runs. Kept apart from the sync half, so the planner, which never
  moves a ticket, is never granted what moves one.
- `syncWritesExternally` — moving a ticket is an external write, and
  `writeScope.ts` refuses those below `external-writes`. At `draft-pr` every
  GitHub label change would have been denied. A binding that syncs off-repo now
  lifts `work-queue` to `external-writes`, which also means an admin to trigger
  it; `noTracker` leaves it at `draft-pr`.

Two enforcement changes came with those, because the allow-list could not carry
them:

- **Any `curl` or `wget` aimed off this machine is an external write.** A GET is
  not harmless when the agent has just read a tracker token, so the Jira grant
  is usable only at `external-writes`. Loopback stays allowed, which is what lets
  a read-only audit ask a local server for its health.
- **`gh issue edit` may add or remove labels and set the milestone, nothing
  else**, at every scope. `Bash(gh issue edit*)`'s wildcard admits `--title` and
  `--body` as readily as `--add-label`, and the binding's promise not to rewrite
  what a human filed was prose until this.

Neither would have held while the runner handed the allow-list to the SDK as
`allowedTools`. The SDK approves a matching call _before_ `canUseTool` runs, so a
pre-approved `gh issue edit --title ...` never reached any of these checks. The
runner now passes the SDK no allow-list at all; `canUseTool` applies the same
list itself, so nothing granted is lost.

### The ticket-key regex was the silent half

`extractTicketKeys` matched `/\b[A-Z]{2,10}-\d+\b/` and was commented
"Jira-style keys". A GitHub issue is `#482`, which it does not match — so a repo
on `githubTracker` would have recorded `ticketKeys: null` on **every** run while
nothing errored. Provenance degrading to nothing, quietly, is the exact failure
this module exists to prevent.

It now matches both shapes, and caps the issue number at five digits to keep
six- and eight-digit hex colours out. `#abc`-style shorthand that happens to be
all-numeric still collides, and that is the accepted trade: a false key is
visible in the provenance strip and costs a glance, a missing one is invisible
and costs the record.

### Still Jira-shaped: the issue-_creating_ path

`fix-pr-comments`, `pr-loop-analyzer-subagent` and `ai-smell-scan` still read
`{{trackerProjectKey}}` and `{{trackerParentIssue}}` directly. They are a third
mechanic — filing a new issue, rather than reading a backlog or moving a ticket —
and they are untouched and working. That mechanic is the one the findings
pipeline needs, so it is deliberately left for the work that will actually
exercise it.

---

The entries below come from the 2026-09-28 architecture review, which re-scoped
Arnold as a vendor-agnostic team tool. `docs/architecture.md` Section 0 is the
plan they belong to.

## 21. Abstract over the harness, not the model

Arnold must run an agent on more than one LLM vendor. There are two places to put
that seam.

**Rejected: at the model API.** A gateway plus Arnold's own agent loop. That
means rebuilding tool calling, file editing, context management and subagents,
which is the one thing every coding-agent harness already does well and keeps
improving. Arnold would spend its life chasing them.

**Chosen: at the harness.** Claude Code, Codex, Gemini CLI and OpenCode run
behind one `Harness` interface — `start(spec, sandbox)` yielding normalised
events, `cancel()`, and a `capabilities` record — and the manifest names which
harnesses an agent may use. The transport is the Agent Client Protocol where it
works headless, and each CLI's own JSON event stream where it does not. The raw
vendor payload is stored beside every normalised event, so a normaliser bug
loses nothing.

**Consequence:** the Agent SDK stops being Arnold's execution layer and becomes
one adapter. `runner.ts` and `sdkAdapter.ts` split along that line. `prompt.ts`
becomes more important, not less: rendering a prompt is now Arnold's job for
every vendor, so it must not be traded for Claude's native slash-command
substitution, however convenient that would be for Claude alone.

**Unverified:** whether ACP holds up in a headless worker. The harness spike
(Section 0, step 1) exists to find out before anything else depends on it.

## 22. The sandbox is the enforcement boundary; the tool gate is advice

DECISIONS #2 made enforcement Arnold's core value, and #3 said write scope is
enforced twice: `canUseTool` refuses the call and the executor does not mount the
credential. Only the first half was ever built, and it has two problems.

**It is Claude-only.** `canUseTool` is an Agent SDK callback. Under #21 an
enforcement layer that exists for one vendor is not an enforcement layer.

**It parses shell strings, which cannot be made complete.** Probed against the
real gate on 2026-09-28:

| Command                                 | Allow-list       | Scope       | Gate says | Should say             |
| --------------------------------------- | ---------------- | ----------- | --------- | ---------------------- |
| `git log --output=src/x.ts`             | `Bash(git log*)` | `read-only` | allow     | deny: it writes a file |
| `git -C . push origin main`             | `Bash(git *)`    | `read-only` | allow     | deny: it pushes        |
| `git push origin main` (control)        | `Bash(git *)`    | `read-only` | deny      | deny                   |
| `ls \| awk 'BEGIN{system("git push")}'` | `Bash(ls *)`     | `read-only` | deny      | deny                   |
| `ls \| sort -o src/x.ts`                | `Bash(ls *)`     | `read-only` | deny      | deny                   |

`vcsMutationIn` anchors on `^git\s+push`, so any global option before the
subcommand (`-C`, `-c`, `--git-dir`) walks past it; and a read command with a
writing flag is invisible to a gate that looks for write commands. Both will be
fixed, and the next one will be found after them. That is the nature of the
approach, not a quality problem with this file.

So a write scope now compiles into three layers, most trustworthy first:

1. **Sandbox profile.** A container around the worktree. `read-only` mounts it
   read-only, allows no network except the LLM gateway, and holds no
   credentials. Higher tiers add a writable mount, then a forge token scoped to
   the one repo. It parses nothing, so it holds whatever the agent tries.
2. **Harness-native config.** The manifest translated into Claude permission
   rules, Codex sandbox and approval modes, or Gemini tool excludes. Best effort:
   its value is a clean denial in the transcript.
3. **The permission callback** — ACP's where available, `canUseTool` for the
   Claude adapter. `writeScope.ts` lives here, and keeps the rules a filesystem
   cannot express: bookkeeping globs, label-only issue edits, `.claude/` and
   `.env*` denials.

**Consequence:** until layer 1 exists, the scope badges in the UI overstate what
is enforced on a host where `gh` and SSH credentials are live. The two bypasses
above should be closed in `writeScope.ts` regardless, with smoke cases, because
layer 3 remains the one that explains a denial.

## 23. The engine and the registry are separate repositories

`registry/` is TypeScript imported by the app. Adding an agent is a code change
and a restart, and a team's agents are committed into the engine's repository.

That is wrong for a tool meant to move between employers. The engine is
personal, MIT-licensed property; a team's agent definitions, prompts and
per-repo bindings are the team's. So:

- **The engine** is this repository.
- **A registry** is a separate git repository, loaded at runtime and validated
  with zod rather than by the TypeScript compiler. A deployment points at one or
  more of them; sync reads them the same way it reads a target repo's `.claude/`
  today.
- The definition format assumes no vendor. A repo's `.claude/commands/` becomes
  one importer, not the model.

**Rejected: keep TypeScript manifests and publish the registry as a package.**
Type-checked manifests were a real benefit, but they bind every registry to the
engine's build, and they make "a team edits its agents" mean "a team rebuilds
Arnold". zod gives the same refusal at load time, with the error in the console
rather than in a build log.

**Consequence:** the definition/binding split already visible in
`registry/ledtraad/` becomes a file-layout rule. Definitions carry the prompt,
argument shape, outcome shape, reason codes and the write-scope ceiling.
Bindings carry the repo, values, budget and the granted scope, which may only
narrow the ceiling, never widen it.

## 24. Rent the plumbing: gateway, Postgres queue, OIDC, MCP

The Phase 1 and 3 plan named Redis, BullMQ, Redis pub/sub and a team IdP. Each is
replaced by something that already exists and removes a moving part.

- **An LLM gateway (LiteLLM) for keys, caps and cost.** Each run gets a virtual
  key with a `max_budget`. That gives caps that hold across vendors, one price
  table instead of each harness's own cost reporting (Claude Code reports USD,
  others report tokens), and provider keys that never enter the sandbox.
  `ledger.ts` stops enforcing and starts reporting.
- **A Postgres-backed queue** (pg-boss or graphile-worker, both with cron)
  instead of Redis and BullMQ. Postgres is already required for the store; a
  second datastore buys nothing a single-team tool needs.
- **Postgres `LISTEN/NOTIFY` feeding SSE** instead of Redis pub/sub. `bus.ts` is
  still the only file that changes.
- **Auth.js against any OIDC provider**, off in solo mode. No assumption of a
  particular team IdP.
- **MCP servers for integrations**, not shell. The tracker bindings of #20 reach
  Jira through `curl` and GitHub through filtered `gh` flags; an MCP server gives
  per-operation grants (`add_labels` allowed, `update_issue` not) and deletes the
  flag parsing. The same applies to `plan-week`'s calendar read, which is the
  only reason that agent is `needs-local-session`.

**Rejected: n8n or a similar workflow engine as the core.** It is good at "when
X, call Y" and has no notion of a leased worktree, a write scope or a run as a
durable record. It fits in front of Arnold as a trigger source, calling the same
dispatch endpoint as the UI.

## 25. Arnold exposes itself over MCP

The web console is not the only client worth having. An MCP server over the
dispatch and query layer — `list_agents`, `dispatch_run`, `get_run`,
`list_findings`, `triage_finding` — lets any MCP-capable assistant, from any
vendor, trigger a team agent and read its history. It goes through the
Dispatcher like every other caller, so every refusal in `dispatchRun` (archived
repo, budget, execution mode, role) applies unchanged.

## 26. Useful to its author before it is ready for a team

The 2026-09-28 order (Section 0) put the vendor-agnostic test first and findings
sixth, and kept every agent above `artifacts` held until auth, which came last.
Two things made that the wrong order for a tool with one user.

**Nothing in it paid off soon.** The first `doc-drift` run on ledtraad found five
real, measured drifts, and they died in the transcript: Arnold records a count,
not the findings, so a second run re-reports all five. The fix is a thin slice of
ROADMAP Phase 7, and it needs none of the infrastructure ahead of it.

**The hold could never lift.** The held agents give "no auth or per-tier
credentials" as the reason, and Section 0 defers auth until someone other than
the author uses the console. For the author on localhost that is never. But the
risk the hold guards against is what an agent can _do_, not who pressed the
button, and DECISIONS #22 already names the sandbox as the boundary that
contains that. So in solo mode the sandbox releases `working-tree` and
`draft-pr`; auth becomes a precondition for those tiers only once the console is
shared.

The order of work is now: useful on ledtraad, sandbox, mutating agents (Phase 4),
harness spike, gateway, Postgres queue, registry split, the rest of findings,
auth. Nothing was dropped; the vendor-agnostic steps run after the sandbox
instead of before the first useful day.

## 27. Phases are numbered in build order, and a replan renumbers them

The roadmap used to number phases by what they are (Phase 3: Auth and write-scope
gating) and then kept a separate "build order" list to say which came first. That
needed two indexes to answer "how far along is Arnold?", and no phase number said
whether it was done or next. Jonas asked for one index: phase numbers are the
build order, so Phase 1 is built first, and when priorities change (as they did
on 2026-10-01 when "useful on ledtraad" jumped the queue) the phases are
renumbered. That is ordinary replanning, and it costs one decision entry.

**Rejected:** keeping the old numbers stable and adding the sequence on the side.
It spared edits to issue titles and code comments, which is a convenience for the
editor, not for the reader.

Renumbered 2026-10-02. Features follow their phase (`<phase>.<n>`).

| Old phase                                            | New phase | Notes                                                              |
| ---------------------------------------------------- | --------- | ------------------------------------------------------------------ |
| 0                                                    | 0         | POC, unchanged                                                     |
| 7 (first three features), 4 (work orders reach code) | 1         | Useful on ledtraad; built 2026-10-01 and 2026-10-02                |
| 3 (sandbox, gate)                                    | 2         | Sandbox and a hardened gate                                        |
| 4                                                    | 3         | Mutating agents                                                    |
| 8                                                    | 4         | Vendor-agnostic harnesses (harness spike, gateway, scoring, spend) |
| 1                                                    | 5         | Real infrastructure (Postgres queue, worker)                       |
| 2                                                    | 6         | Registry and run trees (registry repository)                       |
| 7 (rest)                                             | 7         | The rest of the findings chain                                     |
| 3 (auth)                                             | 8         | Auth                                                               |
| 5                                                    | 9         | Scheduling and budget (not scheduled)                              |
| 6                                                    | 10        | Reach (not scheduled)                                              |

Old Phase 8 was added on 2026-10-02 for the harness spike and gateway, which
until then lived only in `docs/architecture.md` Section 0. Old Phases 3 and 7
split because their features were built at different times.

## 28. The sandbox is a Docker container

Roadmap feature 2.1 needs a boundary around each run: what the container can
reach decides what the run can do (decision 22). Three backends were considered:
bubblewrap around the `claude` process, a Docker container around it, and Claude
Code's own `sandbox` setting.

**Chosen:** Docker. It confines the Read tool, Bash and the repo's hooks alike,
controls the network, and is the same sandbox the hosted deployment (feature 8.2)
will run, so nothing built now is thrown away. The author also uses Docker
professionally and wants the practice.

**Rejected:** bubblewrap, which is lighter on a single Linux machine but would be
replaced when Arnold is hosted and does not exist on macOS or Windows; and Claude
Code's `sandbox` setting alone, which covers only Bash commands and leaves the Read
tool and the hooks unconfined (it can still be an extra layer).

The design is in `docs/features/2.1-sandbox-per-write-scope.md`.

## 29. The Docker sandbox works through `spawnClaudeCodeProcess` (spike result)

The spike for feature 2.1 (DECISIONS #28) ran `sandbox-doc-drift` end to end with
the whole `claude` process in a container: `drift-found`, $0.25, 13 turns, and the
container named for the run started and exited 0. Cancelling a run stops the
container, and the run still records its cost.

**What it took, and so what the design needs:**

- The SDK accepts a custom spawner. `docker run -i` returns a `ChildProcess`,
  which already satisfies `SpawnedProcess`, so the SDK's stdin and stdout protocol
  passes straight through.
- Three read-only mounts are enough for `read-only`: the worktree, the bare mirror
  (git needs it), and the directory holding the `claude` binary. All at the same
  absolute paths as on the host, so git worktree pointers and transcripts agree.
- The binary is the SDK's native executable, dynamically linked against glibc, so
  an Ubuntu 24.04 image runs it unchanged.
- The environment is an allow-list: model auth and the SDK's own variables are
  kept, and `DATABASE_URL`, tokens and cloud keys are not passed. `HOME` is a
  per-run `tmpfs`, so `~/.ssh`, the `gh` login and `.env.local` do not exist for
  the agent. Credentials travel in a mode-0600 `--env-file` that is deleted once the
  container produces output.
- An empty `HOME` also keeps the operator's user-level skills out of runs. The
  slash-command list in the init event dropped from 51 to 43 entries, including
  `artifact-capabilities`, `artifact-design` and `artifact-diagramming`. The two
  runs were on different repos, so not every difference is a skill; this is
  partial evidence for #15, not proof.

**Gotcha:** finding the `claude` binary through `require.resolve` or
`import.meta.url` fails inside the Next server, because the bundler rewrites both.
The path is found on the file system from the repo root instead.

**Artifacts tier, checked end to end:** a throwaway agent (`sandbox-readme-report`,
write scope `artifacts`, glob `reports/*.md`) wrote its one file through the single
writable mount, owned by the host user, and the runner collected it as an
artifact ($0.12, 4 turns). A glob at the workspace root is refused because it
cannot be narrowed to a directory.

**Still open:** profiles for `working-tree` and above (they throw, so they cannot
run sandboxed by accident), the solo-mode release (#35) with a canary self-test,
and network egress, which waits for the gateway (Phase 4).

## 30. Write tiers in the sandbox: what each can do to git, and where a push goes

Feature 2.1, step 4: profiles for `working-tree`, `branch-push` and `draft-pr`.
`external-writes` still has no profile and refuses to run sandboxed.

**`working-tree`** mounts the worktree and the worktree's own git admin directory
writable, and the rest of the mirror read-only. Edits, `git status` and `git log`
work. `git add`, `git commit` and `git checkout -b` fail, because staging writes
a blob object and a branch writes a ref, and both live in the mirror. So "no VCS
operations" is enforced by the file system, not only by the gate, which has missed
bypasses before (DECISIONS #22).

**`branch-push` and `draft-pr`** mount the mirror writable too, so commits land,
and add an identity for commits (`ARNOLD_GIT_NAME`, `ARNOLD_GIT_EMAIL`, default
"Arnold"). The mirror is shared by every worktree of the repo, so a run at these
tiers could disturb another run's refs; runs on one repo should not overlap at
these tiers until the queue (Phase 5) serialises them.

**Where a push goes.** Each mirror is cloned from the operator's local checkout,
so its `origin` is a local path: that keeps Phase 0 runs network-free, but it means
a plain `git push origin` lands in that checkout and never reaches GitHub. The
sandbox therefore sets `remote.origin.pushurl` for the run, through git's
environment configuration (nothing is written to disk), to the repo's real
remote: a GitHub remote becomes its https URL, authenticated by a token through
`gh`'s credential helper; a local-path remote is mounted writable (used by the
smoke test and local-only repos). Any other remote has no profile. This applies
only inside the sandbox; an unsandboxed run still pushes to the local checkout.
`work-queue` (Phase 3) must run sandboxed for its pushes to mean anything.

**Credentials.** The push token comes from `ARNOLD_GH_PUSH_TOKEN`, or
`ARNOLD_GH_PUSH_TOKEN_<SLUG>` for one repo (a fine-grained token scoped to that
repo is the intent). A GitHub remote with no token refuses to start, naming the
variable. Read-only tiers never get it.

**Verified:** smoke [22] runs real containers (a bare remote, a bare mirror and a
worktree built like the runner builds them): at `working-tree` an edit lands, but
`git add`, a commit and a new branch fail; at `branch-push` a branch, a commit
and a push all work and the branch reaches the remote. A real agent also edited a
file through the `Edit` tool in a `working-tree` container ($0.10, 4 turns).
Writing the smoke test caught two mistakes of mine: a probe whose own redirection
swallowed the command's (so an "edit works" check passed without writing
anything), and `clone --mirror`, which sets a config the runner's mirrors do not
have.

**Not verified:** a push to GitHub over https with a real token (it needs a
token, and a branch on a real repo).

## 31. Solo mode releases the held tiers, and a canary self-test gates each release

Feature 2.1, step 5 (issue #35, DECISIONS #26). Auth is Phase 8, so for the author
on localhost the hold on `working-tree` and above would never lift. The hold
guards against what an agent can do, which the sandbox now contains; it does not
guard against who presses the button, which only auth can.

**The rule** (`packages/core/src/hold.ts`). A scope that can change a repo
(`working-tree` and above) is held unless **both** `ARNOLD_SOLO=1` and
`ARNOLD_SANDBOX=docker` are set **and** the scope has a sandbox profile. So solo
mode alone releases nothing (no sandbox), the sandbox alone releases nothing (the
console might be shared), and `external-writes` is never released because it has no
profile. The hold is computed on every request and shown on the agent card, not
stored on the agent row, so changing the environment needs no registry sync.

**The self-test** (`packages/core/src/selftest.ts`). A profile that exists is not a
profile that holds. Before a run at a sandboxed tier is accepted, a real container
is started with that tier's real profile and asked to do what it must not: read a
canary that exists only outside its mounts, list `~/.ssh`, find a database URL in
its environment, write the root file system, and per tier stage, commit or write
where it should not (and, at the push tiers, commit and push to a local bare
remote). Any unexpected result keeps the tier held and the refusal lists the
failures. A pass is cached for 15 minutes and a failure for 1.

**Two more places enforce it.** The runner refuses to start a tier that needs the
sandbox when the sandbox is off, so a caller that skips the dispatcher still cannot
run unsandboxed. And smoke [13] states the invariant over every registered
manifest, so a new mutating manifest cannot ship runnable by accident. The manifests
the sandbox now releases (`pre-pr-review`, `work-queue`) lost their static
`disabled`; the two external-writes manifests keep theirs, reworded.

**Checked live.** Default console: the working-tree test agent is held, on the card
and at dispatch. Solo mode with the sandbox: the same agent is runnable, dispatch
started a self-test container and then the run container, and the agent corrected a
stale count in a README ($0.11, 4 turns). With the image removed, the tier stayed
held with "Docker or the arnold-sandbox:dev image is not available". Smoke [23] runs
the self-test for every sandboxed tier and also checks that it fails when the
sandbox leaks (the repo mounted writable) and when `working-tree` can write the
mirror, because a test that cannot fail proves nothing.

**Issue #15, now with direct evidence.** On same-day runs, `artifact-capabilities`,
`artifact-design`, `artifact-diagramming` and `schedule` appear in the slash-command
list of an unsandboxed run and are absent from a sandboxed one; bundled commands
(`code-review`, `dataviz`, `design-sync`, `simplify`) are in both. So the operator's
account-provided skills no longer reach a sandboxed run. Unsandboxed runs still
load them.

**Not done.** `external-writes` has no profile. That matters for Phase 3: a
`work-queue` bound to the GitHub tracker declares `external-writes` (it edits issue
labels), so it stays held. Releasing it needs a profile with a tracker token, or the
tracker binding classified differently.

## 32. `external-writes` is the `draft-pr` profile with a tracker token

Phase 2, feature 2.1, issue #64. Decision: give `external-writes` a profile rather
than reclassify the GitHub tracker binding. A label edit is a write to the tracker,
outside the repo, and the scope should say so; hiding it at `draft-pr` would let
that tier edit issues.

**The profile** (`packages/core/src/sandbox.ts`) is `draft-pr`'s: writable worktree
and mirror, pushes to the repo's real remote, a git identity. The difference is the
token. `external-writes` takes `ARNOLD_GH_EXTERNAL_TOKEN` (or `_<SLUG>`), which may
also edit issues and pull requests, and falls back to the push token. `branch-push`
and `draft-pr` read only the push token, so a token with tracker reach never enters
a tier that has no use for it.

**Released the same way** as the other tiers: solo mode with the sandbox and a
passing canary self-test (#31). Smoke [20] checks the token choice, [13] the hold;
[23] runs the self-test for the tier. The Jira binding is not covered: the sandbox
carries no Jira credentials, so a Jira-synced agent would fail, not leak.
`fix-pr-comments` keeps its own hold (the `awaiting_input` answer path).

**Not done:** the profile has not been tried against GitHub with a real token (#65),
and `work-queue` on ledtraad still waits for the other Phase 3 blockers (#26, #53).

## 33. A repo's toolchain is a layer on the base sandbox image

Phase 3, feature 3.1, issue #66. Decision: a layer per repo (`sandbox/images/<slug>.Dockerfile`
-> `arnold-sandbox-<slug>:dev`) rather than one fat image or a toolchain installed at run
time. One fat image would carry every repo's dependencies into every run; installing at run
time needs network and a writable root, which the profiles exist to deny.

`sandboxImageFor(slug)` chooses the image, so a repo with no layer is unchanged. The self-test
now takes the repo and tests that image (the dispatcher passes it), because a layer is a
different container from the base. `pnpm sandbox:build` builds the base, then every layer.

ledtraad's layer matches its static CI job, and `ledtraad-pre-pr-review` is bound to it with
an allow-list of exactly those commands (the example agent's names `tsc`, `vitest`, `eslint`).
Not covered: the corpus, `.venv` and torch stack, so corpus-dependent checks are reported as
not run. Not done: a first real run of the agent on a ledtraad branch.

## 34. Arnold prepares what an agent would discover, and runs the checks itself

Phase 3, issue #75. The first `ledtraad-pre-pr-review` run cost $2.61 for a 40-line
diff: 47 turns on the default model, 21 Bash and 15 Read calls to find the diff, the
conventions and the CI commands, and 27k of its 38k output tokens spent thinking. Every
turn re-reads the conversation so far, so discovery is the expensive part, and none of
it needed the model.

**Decision:** a manifest may declare `prepare`: the branch diff (`diff.baseArg`), files
to inline, and checks to run as argv. Arnold computes them before the query and appends
a "Context prepared by Arnold" block to the prompt. The diff and files are read on the
host with git and the file system; checks run in the agent's own sandbox profile (on the
host only when the sandbox is off, which the runner already refuses for any scope that
writes product code). Preparation never fails a run: a missing base or a timed-out check
is written into the block as exactly that, and the agent can fall back to its tools.

Alongside it: `model` and `effort` per manifest (unset means the top model at high
effort, which is how the review got expensive), and `tools.disallowedTools`, passed to
the SDK so the model never sees the tool and also refused by `canUseTool`. Review agents
disallow `Agent` and `Task`: a subagent starts a fresh context and re-reads the repo.

**Rejected:** letting the agent keep discovering, with a lower `maxTurns`. That caps the
bill by stopping the review before it is done. **Not inlined:** `CLAUDE.md`, which
`settingSources: ["project"]` already puts in the system prompt.

**Visible, not guessed:** the run header shows cost per model and token class (input,
cache read, cache write, output) from the persisted `result` event, so older runs show
it too. Thinking is inside output; the SDK does not report it separately.

**Measured** (the same ledtraad branch, `feat/bm25s-42`, 2026-11-03). `sonnet` at medium
effort with `maxTurns` 20 cost $0.52 and ended at the turn cap without a summary (failed).
With `maxTurns` 30 and a prompt that tells the agent what not to redo, it cost $0.59 in 28
turns and succeeded: the pyflakes failure fixed, all checks green. It did **not** find the
`_build_bm25` docstring gaps (the IDF clamp and the score scale differ from `rank_bm25`)
that the top model found; it read "as before" and passed it. So a cheaper model does the
deterministic part as well for a quarter of the price, and the reading part is the open
question: that is what escalation is for.

**Escalation.** A manifest may declare `escalate`: a stronger `model`, its own `maxTurns`,
a `focus` (its one job) and triggers, decided by Arnold in `escalate.ts`. After a first pass
that ended cleanly, if a trigger fires Arnold starts a second query in the same worktree,
handing it the focus, the first pass's report and the diff, and told not to redo the first
pass. The triggers: the first pass ends its report with a fenced `{"escalate":[...]}` block
(`agentFlags`); the diff changes a file matching `changedPaths`; the diff changes at least
`diffLines` lines. The costs are summed per model (the run page shows both rows).

**Why a trigger can be a property of the diff.** "The agent asks" is not enough: the cheap
pass read a docstring claiming the new library behaves "as before" and passed it with
confidence. A model that misses a finding is not unsure about it. For ledtraad the trigger
is a changed dependency manifest (`requirements*.txt`, `pyproject.toml`, `package.json`),
where every comment about the old library's behaviour becomes a claim to check, plus the
agent's own flag. This is tuned to the one case measured; widen it when a second one shows
what else the cheap pass misses. 4.3's scoring is the long-term way to find out.

**A failed second pass does not discard the first.** The first pass is a finished review.
A second pass that errors (its turn cap, say) is logged and the run keeps the first pass's
result; its spend is still counted. A stop by the operator or the wall clock ends the run.

**Measured** (same branch, 2026-11-03): sonnet at medium, then opus on the changed
`requirements.txt` and the agent's own flag: **$1.44 in 40 turns** ($0.53 sonnet, $0.92 opus)
against $1.97 to $2.61 in 47. The second pass found what the first missed: rank_bm25 floors a
negative IDF at `epsilon * average_idf` and bm25s does not, so the `_build_bm25` docstring's
"as before" was wrong; it rewrote it, and noted that no test has ever called a real
`get_scores`. It hit its 20-turn cap before checking the three call sites' comments, so the
run was not as complete as the baseline. With the cap at 30 (second run, same branch): **$1.57 in
47 turns** ($0.49 sonnet, $1.08 opus), finished with a summary. It found the same IDF-clamp gap
(the `epsilon=0.25` floor), the "both lanes" comment in `requirements.txt` that is stale now there
are three, and the unstated assumption that the corpus is fed as raw `_tokenize` strings; it
added a skip-if-absent test pinning the `get_scores` contract. It could not read the library
(`/opt/venv` is outside the workspace, and bm25s is not installed in the ledtraad image, so those
tests skip); the focus said to read it, now corrected. The 2.5x score-scale gap was still not
named as such.

**The second pass reads the libraries (2026-11-16).** The 2.5x gap stayed missing for a plain
reason: it is a line in the library's formula (bm25s `robertson` has no `(k1 + 1)` in the
numerator, rank_bm25 does), and nothing in the sandbox could read either library. The baseline
had found it from the top model's memory at high effort. Two changes: `tools.readRoots`, absolute
paths in the sandbox image that Read, Grep and Glob may open besides the worktree (honoured only
in the sandbox, lexical, never a write target, `/` refused), and ledtraad's image carries the
pinned source of both libraries under `/opt/reference`, installed `--no-deps` off `sys.path` so
`import bm25s` still fails as in CI. The focus now makes the pass list every behavioural
difference of a swapped library (formula and scale, defaults, edge cases, return shape) and who
consumes each. **Rejected:** installing the libraries into the venv, which would make the
sandbox's checks pass where CI's cannot, and opening `/opt/venv` whole.

Measured on the same branch: **$1.55 in 44 turns** ($0.64 sonnet, $0.92 opus), 10 reads under
`/opt/reference`. It found the 2.5x scale and who sees it (`chunk["score"]` in keyword mode; RRF
does not), the IDF floor, and one thing no earlier run had: `bm25s.get_scores([])` raises
IndexError where rank_bm25 returned zeros, so a question of only stop-words would 500; it fixed
that with a guard. It did not flag the stale "both lanes" comments this time (the run before
did). Against the baseline's $1.97 to $2.61 that is 20 to 40 percent cheaper, not a small
fraction: the saving is in the first pass, and a library swap is the dear case by design.

**Not done:** the escalated model is not scored against known findings (feature 4.3), so
"as good" is still compared by hand. Escalation has not been run on a second repo.

## 35. `onChanges` delivers a working-tree run's changes; pushing stays a write scope

Phase 3, feature 3.2, issue #79. A `working-tree` agent edits a worktree in Arnold's
mirror and may not commit. After #78 its changes reach the checkout as a patch, on a
click. Some agents are trusted enough that the click is only a delay.

**Decision:** a manifest field `onChanges`, `patch` (default), `branch` or `commit`, for
`working-tree` agents only. `syncRegistry` refuses any other value, and anything but
`patch` at another scope; a bad value read back from the database runs as `patch`.

- `branch`: Arnold commits the changes on `arnold/<agent>/<run>` and fetches that branch
  into the checkout. The checkout's own branch, index and files are untouched.
- `commit`: as `branch`, then `git merge --ff-only` in the checkout, only when the run's
  base branch is checked out, its tip is still the run's base commit and the tree is
  clean. Otherwise the result is `branch`, with the reason recorded.

Arnold does this on the host after the run, not the agent in the sandbox, so the agent's
limits do not change: no git writes, a read-only mirror. The commit is built with
plumbing (`read-tree`, `add` into a throwaway index, `commit-tree`, `update-ref`), so no
hook runs and the worktree stays as the run left it. The message is written by Arnold
from the agent id, the run id and the base; the author is `ARNOLD_GIT_NAME` and
`ARNOLD_GIT_EMAIL` (default `Arnold <arnold@localhost>`), never the operator's identity.
Only a run that succeeded is delivered: a cancelled, timed-out or failed run keeps its
patch and nothing else. The patch is stored in every mode.

**`push` is not a mode.** Pushing needs a token and reaches a remote, which is what the
`branch-push` write scope and its sandbox profile exist to gate (DECISIONS #30). A
delivery setting that pushed would be a second, ungated way to the same place.

The run row records the branch and commit in the Notary's `branch` and `headSha`
columns, and how far the delivery got in a new column, `Run.changesDelivery` (run
`pnpm db:generate && pnpm db:push` after pulling).

**Not done:** no agent uses `branch` or `commit` yet (`ledtraad-pre-pr-review` stays on
`patch`), so neither has been seen on a real run or in a browser; `pnpm smoke` covers
the git work against throwaway repos.

## 36. A question parks the run, and the answer starts a new pass in the same worktree

A `needs-human` agent asks by ending its pass with a line starting
`ARNOLD-QUESTION:`. The Runner records what the pass cost, sets the run
`awaiting_input` and keeps the worktree leased. The answer, given on the run page,
starts a new pass of the same run there, with the original prompt, the agent's own
report, the question and the answer. The dispatcher therefore starts `needs-human`
agents; only `needs-local-session` is refused. Answering checks the tier hold, the
sandbox self-test and the day's budget again, and a run asks at most five times.

**Rejected:** resuming the SDK session. A sandboxed run's session transcript lives in
the container's temporary home and dies with it, and a prompt is something every
harness (Phase 4) can take. The cost is that the new pass has to look at the worktree
again.

**Rejected:** holding the process open while it waits. It would spend the wall-clock
budget on the operator and lose the question on a console restart.

## 37. Arnold pushes an agent's bookkeeping; no agent pushes to the default branch

Phase 3, feature 3.1, issue #26. `plan-week` and `work-queue` keep state under
`.week-plan/` that belongs on the default branch. The `mainBookkeeping` grant let the
agent commit and push it, with the tool gate vetting each command against the diff.

That could not work, and was not safe:

- `plan-week` runs at `artifacts`, whose sandbox mounts git read-only and holds no
  token, so its commit and push fail whatever the gate says.
- `work-queue` commits on `main` and then pushes. The gate compared `main..HEAD`,
  which is empty once the commit is on `main`, so the push was always refused.
- The gate looked for the default branch by name in the second operand. At
  `branch-push` and above, `git push origin +main`, `feat main`, `HEAD`,
  `heads/main`, `"main"` and `feat --force` were all allowed.
- A gate reads a command line before any of it runs, so in `git add x && git commit
&& git push` it vets a diff that does not have `x` in it yet.

**Decision:** the agent leaves its state files uncommitted. After a run that succeeded,
Arnold takes the files that changed since the run's base and match the grant, builds one
commit on the remote's own tip with plumbing in a throwaway repository, and pushes it
(`bookkeeping.ts`). Nothing else can be in the commit, because nothing else is put in it.
The push is never forced; if the branch moves first the commit is rebuilt, up to three
times. A granted file that also changed on the branch since the run started stops the
whole push, because Arnold does not merge files. The result is a line in the run's log.

The gate then has a simpler rule that holds at every tier: a push names `origin` and one
or more plain branch names, none of them the default branch, with no flag that forces,
deletes or widens it. Anything it does not recognise is refused.

**The worktree's git configuration is never loaded for this**, because at the push tiers
the agent could have written it, and git configuration can name programs to run on the
host. Other host-side git calls (the release check, the patch) still load it.

**Rejected:** fixing the gate's parsing and keeping the agent's push. It leaves
`plan-week` without a way to push at all, and the ordering problem has no fix in a gate.
**Rejected:** a tool the agent calls to push mid-run. `work-queue` committed once before
its first order and once at the end; one push at the end carries the same files.

**Cost:** a cancelled, timed-out or failed run pushes nothing, so its park files are only
in the run's artifacts. That is the rule `onChanges` follows (#35).

**Also in this change:** `pre-pr-review` ends its summary with one json block that is both
its outcome (`clean`, `fixed`, `issues-left`, with a reason code) and its request for a
second pass. When there is a second pass, that one writes the block for the whole review.

**Not verified:** a push to GitHub with a real token (#65 covers the sandbox's; this one
is made on the host), and neither prompt change has been run by a model.
