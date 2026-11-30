# pi-subagent-rpc-extension reference

Authoritative tool schemas and RPC contracts live in
[`src/wire.ts`](../src/wire.ts), [`src/schemas.ts`](../src/schemas.ts),
[`src/subagent.ts`](../src/subagent.ts), [`src/team-service.ts`](../src/team-service.ts),
[`src/child.ts`](../src/child.ts), and
[`src/rpc.ts`](../src/rpc.ts).

## 1. `subagent` tool (`main` only)

- **`run`**: Hires a new member, posts `joined: <name> — <description>` to the
  board, and starts a `pi --mode rpc` run on `message`.
  - `name` (required): `2–24` chars matching `/^[a-z][a-z0-9-]{0,22}[a-z0-9]$/`.
    `main`, `all`, and `team` are reserved. Names are never reused within a team,
    including after retirement; use `team send` to message an existing member.
  - `description` (required): One-line role description, up to `100` characters.
  - `message` (required): Initial task prompt.
  - `model`: `provider/id[:thinking]`. When `from` names a member, defaults to
    the model and thinking its session uses when the conversation is copied,
    also with an `at` that selects an earlier entry; a `switch` still pending
    on the source stays with it. Otherwise defaults to the parent's.
  - `cwd`: Working directory (resolved from the parent's `cwd`; defaults to the
    source member's `cwd` when `from` names a member, otherwise the parent's).
  - `args`: Extra Pi CLI options (`--tools`, `--exclude-tools`, `-e`,
    `--no-mcp`). Defaults to the source member's `args` when `from` names a
    member, otherwise none. Cannot include mode, session, model, provider, or
    thinking flags (`--mode`, `--print`, `-p`, `--no-session`, `--session`,
    `--session-id`, `--session-dir`, `--continue`, `-c`, `--resume`, `-r`,
    `--fork`, `--export`, `--model`, `--provider`, `--thinking`), and cannot
    remove the `team` tool or unload this extension.
  - `from`: Member name (retired allowed) or `"main"` to fork the new
    member's session from. Copies the source conversation without modifying
    the source. A running source keeps running: the fork gets its conversation
    as saved at that moment, without a reply still in progress, and the
    source's queued actions stay with the source. Fails if a member source is
    launching (`"<from> is launching; fork from it once it has started"`),
    has a control call in flight (see Control calls), has no session file
    (`"<from> has no session yet"`), or `"main"` has no session file
    (`"the main session has no session file yet"`). All validation
    completes before any directory, session file, or team record is created.
  - `at`: Entry ID from `subagent tree` to fork at (rejected unless `from` is
    set, except on `rewind`, with `"at applies to rewind and run with from only"`).
    Defaults to the source member's leaf, kept as it is. On `main`, defaults to
    the point before the current assistant turn (or `main`'s leaf if none).
    An explicit `at` and the `main` default apply the leaf rule. Appends the
    fork move notice (`[team] This session was forked from ...`), counts
    inherited branch messages as seen, and leaves context use unknown until
    the first reply.
  - `waitMs`: `0–240000` (default `30000`). Waits up to `waitMs` for completion
    or an incoming message for `main`.
- **`status`**: Without `name`, lists non-retired members at once and rejects
  `waitMs`; `team wait` waits for whichever member finishes first. With `name`,
  waits up to `waitMs` (`0–240000`, default `30000`) while busy and returns the
  progress report or final result (also works on retired members).
- **Waits**: A `run`, `status`, `compact`, `rewind` (with `message` and
  `wake: true`, on a stopped member or with `when: "now"`), or `switch` (with
  `message`) wait also ends early when a
  message for `main` is pending, or when another member ends whose result
  another call returns; the progress report then names that member.
- **`abort`**: Requires `name` and `retire: true | false`, plus optional
  `when: "next" | "now"`.
  - Stops the run or compaction, cancels any queued compaction or rewind, and
    sets the abort lock (`stopped (only main wakes it)`). New work from `main`
    lifts it: a direct message, `switch` with `message`, `rewind` with `message` and
    `wake: true`, or a post-compaction run with `message` and `wake: true`.
    `compact` or `rewind` with `wake: false` preserves the lock.
  - `retire: true` permanently removes the member from the active roster,
    `status` list, Team footers, and `"all"` mentions; future `team send`,
    `compact`, `switch`, `rewind`, or `abort` calls targeting it fail (`status`,
    `tree`, and `run` with `from` still accept retired members). Its session
    directory, `final.md`, and `team.jsonl` records remain on disk, and the
    result lists unread direct messages left in its inbox.
- **`compact`**: Requires `name`; accepts `instructions` (`<= 8000` chars),
  `message`, `wake` (default `true`; `false` requires `message`), `when`
  (`"next"` or `"now"`), and `waitMs`.
  - **Stopped member**: Runs a compaction process immediately; direct messages
    wait until compaction finishes (`compacting; reads it afterwards`).
    - Without `message`: Compacts and stays stopped.
    - With `message` and `wake: true` (default): Compacts, unlocks, and starts a
      new run on `message` as `main`.
    - With `message` and `wake: false`: Writes `message` verbatim into the
      member's session after the summary (`[team] main → you (direct), written after the compaction for your next run:`)
      and leaves the member stopped (and locked if locked). If no compaction
      completed (`Nothing to compact`, `Already compacted`, or error), `message`
      is not written and the result notifies `main`.
  - **Running member**: `when: "next"` (default) compacts at the next safe point
    and continues the run (reading `message` if given); if the run ends first,
    it compacts afterward as a stopped member. `when: "now"` stops the run
    immediately and compacts as a stopped member. Until the run continues
    after that safe-point compaction, another `compact` fails
    (`"<name> is already compacting or has a compaction queued"`), although
    the member shows as running.
  - **Nothing to compact at a safe point**: When Pi finds nothing to compact,
    for example because the member just compacted itself, the run continues;
    the member's prompt and `main`'s notice both say so, and when
    `instructions` were given, the notice adds that they were not applied.
- **`switch`**: Requires `name` and `model` and/or `thinking` (`off`, `minimal`,
  `low`, `medium`, `high`, `xhigh`, `max`), plus optional `when`, `message`, and
  `waitMs`.
  - Saves the member's model and thinking settings for later runs. When its
    context use is known, changing the model notes that the next request starts
    without a prompt cache and pays full input price.
  - Without `message`, a running member switches at its next safe point; a
    stopped or compacting member uses the new settings from its next run.
  - With `message`, a stopped member unlocks and runs on `message` at once; a
    busy member requires `when: "now"` to stop first and launch on `message`.
- **`tree`**: Requires `name` (works on retired members; rejects extra
  parameters). Queries a live member process when running, or reads its session
  file once exited; returns `"<name> has no session yet."` when no session file
  exists.
  - Lists entries depth-first, oldest sibling first: `*` marks the active
    branch, `@` marks the leaf (or its nearest shown ancestor when the actual
    leaf is a hidden entry), and `  ` marks other branches. Indent grows by two
    spaces for each sibling after the first at a branch point, keeping linear
    histories flat.
  - Shows messages by role, team/custom messages (`custom:<customType>`),
    compactions, and branch summaries; hidden bookkeeping entries are omitted
    and their children attach to the nearest shown ancestor. Each summary is one
    line up to `100` characters (omitting the colon when empty), assistant tool
    calls append ` [tools: ...]`, and tool results show the tool name. Output is
    capped at `16000` characters, keeping the last lines with
    `… <n> earlier lines omitted` after the header line.
- **`rewind`**: Requires `name` and `at`; rejects retired members. Accepts
  `message`, `wake` (default `true`; `false` requires `message`), `when`
  (`"next"` or `"now"`), and `waitMs`.
  - Checks `at` before acting, so an unknown entry leaves the member
    untouched. Fails with `"<name> has no session yet"` if the member has no
    session file.
  - **Running member**: Without `when: "now"`, returns at once
    (`It rewinds to entry <at> at its next safe point, ...; its result arrives then.`),
    and `waitMs` does not apply. The run stops at its next safe point, and its
    result arrives as for a stop. The rewind applies once the run's process
    exits, also when the run ends on its own first, and `main` gets the notice
    `rewound to entry <at> (leaf <id>) at its safe point.`, or
    `could not rewind (<why>)` with the session as the run left it. Until
    then, status shows ` · rewinds to entry <at> at its next safe point`;
    `abort` and retirement cancel it, and `compact`, another `rewind`, and
    `switch` with `message` fail (`"<name> already has a rewind queued"`).
    A queued stop fails the call; a compacting member or a queued compaction
    requires `when: "now"`.
  - `when: "now"` stops a busy member at once, then rewinds. Cancelling the
    stop leaves the member stopped and locked without rewinding.
  - Applies the leaf rule, appends a move notice (`[team] main rewound your session to entry <at>; ...`,
    including `\n\nThe main agent's message:\n<message>` when `wake` is `false`),
    makes direct messages held only on the abandoned branch unread so they
    arrive again at the next run, and leaves context use unknown until the next
    reply.
  - With `message` and `wake: true`, unlocks the member and runs `message` from
    the rewound point; otherwise leaves the member stopped with its lock
    unchanged. Its unread direct messages then wake it under the usual wake
    rules, except those the move made unread again, which wait for its next
    run.
  - Files in the working directory keep their current contents; the move
    notice tells the member so.
- **Control calls**: While a `compact` or `switch` with `when: "now"` stops a
  member and starts its compaction or next run, while a `rewind` call runs,
  and while a `run` with `from` copies a stopped member's conversation,
  `abort`, `compact`, `switch`, `rewind`, and `run` with `from` naming that
  member fail with
  `"<name> is <switching|compacting|rewinding|forking>; try again once that call returns"`.
  `status` and `tree` still work.
- **Leaf rule and move notice** (`rewind` and `run` with `from`/`at`): Unknown
  `at` fails with `"entry <at> is not in <name>'s session; see subagent tree"`.
  For a user message or a team/custom message, the leaf becomes its parent (the
  session start for the first entry, reported as `leaf root`); for any other
  entry, the leaf becomes `at`. Each move appends a team move notice on the new
  branch to persist the leaf position without marking any team message seen.

## 2. Safe points and process termination

Children use the parent's executable and installed Pi package's `./rpc-entry`.
Standalone compiled hosts without that entry file are unsupported.

A running member reaches a safe point after its current tool calls finish and
before its next model request, and when a reply without tool calls is about to
be followed by another request for messages that arrived meanwhile. Queued
actions apply there first; if they stop the run, those messages stay unread
for its next run. An `abort` or `rewind` that arrives while the safe point is
still switching or compacting the member, and a `switch` that arrives during
that compaction, apply at the same safe point, before the run continues. A run
that ends without another model request applies them at its end: a queued
abort reports the run's own result, a queued compaction or rewind applies
after the process exits, and a pending switch applies to the next run. A
member waiting inside `team wait` returns early when `main` queues a
safe-point `abort`, `compact`, `switch`, or `rewind`.

For an immediate stop (`abort` with `when: "now"`, `abort` on a compaction run,
or `compact` / `switch` / `rewind` with `when: "now"`):

1. If Pi has not yet emitted `agent_start` (or `compaction_start` for a
   compaction run), process termination starts immediately.
2. Otherwise, the parent sends `{ type: "abort" }` over RPC stdin and waits up
   to `10` seconds for the run to conclude before termination.
   Windows uses `taskkill /PID <pid> /T /F`; POSIX sends `SIGTERM` to the Pi
   process, followed by `SIGKILL` after `1` s if needed. An unresponsive POSIX
   child may leave descendants; this is not an OS sandbox. The `10` s timeout
   does not bound queued `when: "next"` safe-point requests.

## 3. `team` tool (`main` and all members)

- **`send`**: Omit `to` to post to the board (`#team`), or set `to` (member
  name, `"main"`, or array) for a direct message.
  - `title`: Required to start a board thread (`1–100` chars, single line);
    omitted on replies (`replyTo`) and direct messages.
  - `body`: Required (`1–8000` chars). Put larger content in files in the
    shared working tree and pass the path.
  - `mentions`: Optional member names on board posts (`["all"]` is `main` only).
  - `replyTo`: Optional `#seq`. Board posts reply to board posts; direct
    messages reply to either and include the target's author in `to`.
- **`history`**:
  - Default: Lists visible board threads by latest visible `#seq` (`limit`
    `1–50`, default `20`, up to `16000` chars), with `query`, `before`, `after`,
    and `order` (`"newest"` or `"oldest"`).
  - `with`: Lists direct messages with that member (`main` sees all of that
    member's direct messages).
  - `thread`: Pages the visible reply tree of `#seq` (`limit` default `50`, up
    to `16000` chars), oldest first in tree order; continue with
    `after=<highest seq on page>` (`with`, `query`, and `before` are rejected).
- **`wait`**: Waits up to `ms` (`0–240000`, default `30000`) for a pending
  message (or safe-point request from `main`). For `main`, a member result is
  such a message, and the wait returns early, naming the member, when another
  call returns a member's result.
- **`members`**: Lists `main`, active members with state, context use, and
  role, and the topic.
- **`topic`**: Sets the team topic (`1–2000` chars, `main` only).

### Visibility, digests, wake rules, and replies

- **Visibility**: Members see the board and only direct messages they sent or
  received. `main` reads all messages via `team history`.
- **Board digests**: Unmentioned board posts arrive as a one-line thread digest
  at run start and after tool turns. Digests never wake members, end `team wait`,
  or continue a settling run.
- **Wake rules for stopped members**:
  - Board posts never wake stopped members.
  - Direct messages wake stopped members when sent by `main` or by a member
    whose run was started by `main`.
  - A run woken by another member's direct message cannot wake stopped members.
  - A member aborted by `main` wakes only for `main`.
  - Stuck direct messages stay in the recipient's inbox and send a `team-notice`
    to `main`.
- **Final reply routing**: A run woken by member `X` sends its final reply as a
  direct message to `X` if `X` is still running, or to `main` as a
  `subagent-result` marked `(woken by X; X had stopped)`. Runs started by `main`
  report to `main`. Replies over `16000` chars truncate in the report and write
  in full to `<member dir>/final.md`.

### Context use and team footers

- **Context use**: `ctx 212K/300K 71%` is a member's context tokens after its
  last model reply or compaction, against its compact point (the model's
  context window minus Pi's `reserveTokens` for that model in the member's
  `cwd`). After a compaction at a turn boundary, such as one an extension
  makes, the status shows
  `compacted 370K→? at a turn boundary (ctx known after its next successful reply)`
  until that reply, in the same run or a later one, then
  `compacted 370K→31K at a turn boundary`.
- **Context notices**: Each time a member's context passes another `10%` of
  its compact point, `main` gets a `subagent-notice` that starts no turn.
- **Recipients**: A `send` result shows each recipient's state and context use.
- **Team footers**: When something changed since the caller last saw it,
  results of `subagent` and of `team send` and `wait` end with `Team:` lines
  about it. For `main` they cover every member; for a member, `main`, itself
  (`you`), and the others. The lines about `main` and `you` tell context use
  only.
  - A change is a new state (running, compacting, stopped, error, aborted, the
    abort lock, a pending safe-point action, or other settings for the next
    run), context use reaching another `10%` step, a running member with no
    event for `60` seconds, or, for `main`, a new direct message waiting in a
    stopped member's inbox. Durations, current tools, and token counts within
    a step are no change.
  - Members a result already shows count as seen: a status header, the
    `status` list, a `send` recipient, the `members` list, or a result
    delivered to `main`. A `subagent-notice` that shows a member's context
    counts that context as seen.
  - Lines start with the caller's own context and `main`'s, then errors,
    stopped members, and busy ones, up to `10` lines and a `+N more` line;
    the lines left out follow in the next footer.
  - A `wait` that times out with no change lists the running and compacting
    members, or ends with `Team: no changes.` when none is busy.
  - After the caller's context is compacted, the session starts again, or
    `main` moves in the session tree, the next footer lists everyone again.

## 4. Session files and parent lifecycle

- **Files**: For `<session>.jsonl`, team records live in `<session>/team.jsonl`
  and member sessions in `<session>/subagents/<name>/` (in-memory parent
  sessions use `<tmpdir>/pi-subagent/<sessionId>/`). On load, an unterminated
  tail line in `team.jsonl` gets a trailing newline before new writes, and
  malformed lines are skipped (with a warning when UI is available).
- **Session file safety**: Before reading or changing a member's session file
  on disk (`tree` fallback, `rewind`, or `run` with `from` on a stopped
  member), the parent waits until the member's process has exited, and nothing
  starts the member meanwhile. A running member's session is read from its
  process instead.
- **Reopen, fork, and tree navigation**: Reopening a session restores members as
  `stopped`. On `session_start` and `session_tree`, the current branch receives
  missing messages to/from `main` (latest `10` in full, earlier ones counted in
  a notice) and missing member results without starting a turn. `/fork` and
  `/clone` start a new empty team and post a notice about inherited messages.
- **Parent `Esc` and shutdown**: Aborting `main` (`Esc`) suspends auto-triggering
  until `main` runs again. Session shutdown aborts and terminates all running
  child processes.

## 5. Development checks

`npm test` runs the suite on Pi `1.6.1` in Docker. For an existing local
development installation, `PI_CLI=/path/to/cli.js bash test/local.sh` drives
that CLI directly.
