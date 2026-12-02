# State machines

This document describes the state Prompt Composer keeps across hooks, events and reloads. Update it in the same PR as any change to these states, their triggers or their exits, following the [state machine conventions](https://github.com/lunchbox-labs/.github/blob/main/agent-guidance/state-machines.md), and cover each transition you add or change in `packages/core/tests/`. Paths below are relative to `packages/core`, which the build bundles into both host packages. Known bugs belong in issues, not here.

The core holds one adapter per plugin API generation over shared modules, and each has its own machines:

- [Shared](#shared): capture attempts, composition and expansion, used by both generations.
- [Generation 1](#generation-1-kilo) (`src/v1`): the adapter the Kilo package bundles.
- [Generation 2](#generation-2-opencode) (`src/v2`): the adapter the OpenCode package bundles.

The bundle emits each core module once per package, so a package has one copy of each module-level state; a module that several entries use, such as the include engine and its error classes, goes to a chunk they share. A host profile (`src/host.ts`) is named wherever it changes a machine.

## Shared

### Capture attempts

`captureSnippets` in `src/snippets.ts` makes up to `CAPTURE_ATTEMPTS` (3) attempts. Each one discovers files leniently, reads each file into a source or an error, then confirms nothing changed:

- Successful reads are re-read; one that now differs or fails is a change.
- Failed reads are then read again, as when an editor was saving the file mid-read. A read that failed because the file was replaced between being checked and opened is always a change; any other failed read is a change when it now succeeds or fails with a different message. A failure that repeats unchanged, such as an invalid or unreadable file, is kept.
- The inventory is discovered again; a different set of discovered directories, names or paths is a change.

A change starts another attempt. On the last attempt the latest reads are kept with a warning that ends in the caller's retry advice: to restart the host once edits settle on generation 1, or that prompt files are read again when the next prompt is submitted on generation 2. The result is frozen inside the `expand` and `expandLoaded` closures, and an error entry is thrown again each time an include uses it. The capture's `digest`, computed only when a caller asks for it, covers the directories, every read or read error and the warnings, so two captures with the same digest expand and warn alike. Generation 1 captures once and never asks.

```mermaid
stateDiagram-v2
    [*] --> Attempt
    Attempt --> [*]: discovery throws, capture rejects
    Attempt --> Verify
    Verify --> Attempt: reads, failed reads or inventory changed, attempts left
    Verify --> Published: unchanged, repeated failures kept
    Verify --> PublishedWithWarning: changed on the last attempt, retry advice
    Published --> [*]
    PublishedWithWarning --> [*]
```

### Composition and expansion

These have no state that outlives one call:

- Include expansion (`src/include-core.ts`) is a generator that yields each reference it needs, driven by an asynchronous reader (`expandWithReader`) or one that reads snippets already in memory without yielding to the event loop (`expandWithLoadedReader`). It tracks an include count, `limitReported` and the recursion stack for cycle checks. An escaped marker is written literally, a malformed one is left as written with a warning, a failing one expands to nothing with a warning, and exceeding `promptSize` throws an `IncludeError` that the caller turns into a fallback. Text a user submitted (`SubmittedText`, used by generation 2's prompt hook) differs at its top level only: a failing include stays as written, the limit bounds what the includes add (`addedSize`), and each replaced marker is reported with its range.
- `src/composition.ts` gives one text its outcome: composed, composed with problems, or native kept (an empty result with problems, or expansion threw, for example at the size limit).
- Discovery (`src/discovery.ts`) counts entries and, in lenient mode, leaves out entries that fail with `leaveOut`. `EntryLimitError` stops the walk and becomes one warning.

## Generation 1 (Kilo)

Kilo reruns the server plugin's factory on every instance load but keeps the imported module, so module-level state lasts for the process and closure state is rebuilt on each reload.

### Snippet capture cache

`snapshots` in `src/v1/startup-snippets.ts` maps each host name and resolved directory and worktree pair to the promise of its capture. `startupSnippets` returns the existing promise for a key, so every factory for the same project and host shares one capture until the host restarts, and two hosts never share one. The capture resolves the host's home and custom config directory once, when it starts; the Kilo profile trims surrounding whitespace from the home directory first, as Kilo does.

- The first factory for a key starts a capture ([capture attempts](#capture-attempts)).
- A capture that resolves, with or without warnings, is kept for the rest of the process.
- A capture that rejects, which in practice means `discoveryDirectories` failed (the ancestor limit, or an unexpected `lstat` error on a project config directory such as `.kilocode` or `.kilo`), is evicted so a later factory captures again. Every factory that received the promise while it was pending keeps the rejection, so its config hooks keep the native prompts with an error toast until the next reload.

```mermaid
stateDiagram-v2
    [*] --> Absent
    Absent --> Capturing: first factory for the project
    Capturing --> Resolved: capture() returns
    Capturing --> Rejected: discovery throws
    Rejected --> Absent: evicted
    Resolved --> Resolved: later factories and reloads reuse it
    Resolved --> [*]: process exit
```

### Server plugin instance

Each factory run in `src/v1/server.ts` holds:

- `startup`: the shared capture promise for this project.
- `firstConfig`: true until the first config hook, so option and capture warnings are toasted once per instance.
- `snapshots`: a `WeakMap` from a config object to its native and applied bodies, so a second config hook on the same object restores the native bodies before composing again.
- `warnedSkillCommands`: the skill commands already warned about in this instance, empty after each reload.

The config hook awaits `startup`. If it rejected, the hook shows an error toast and leaves the config unchanged. Otherwise it composes, shows any warnings, writes `config.agent` and `config.command` and records the snapshot. `tool.execute.after` for the skill tool expands includes in skill output from the same frozen capture, or returns the native output with a toast.

```mermaid
stateDiagram-v2
    [*] --> Fresh: factory
    Fresh --> AwaitCapture: config hook
    AwaitCapture --> NativeKept: capture rejected, error toast
    AwaitCapture --> Composed: compose ok
    NativeKept --> AwaitCapture: later config hook, rejects again
    Composed --> AwaitCapture: later config hook, native restored first on the same object
    Composed --> Composed: skill output expanded or kept with a toast
```

`command.execute.before` never changes the command and never throws. When a command's text or subtask prompt holds an include marker and the host lists the command with `source: "skill"`, the first such run of each skill in the instance shows a warning toast that its markers were sent as written; later runs of that skill are silent until a reload, so the diagram below is kept per skill. Configured commands, other sources, commands without markers and a command list that cannot be read never warn, and a command without markers is not looked up.

```mermaid
stateDiagram-v2
    [*] --> Unwarned: factory
    Unwarned --> Unwarned: no marker, not a skill command, or lookup failed
    Unwarned --> Warned: skill command with markers, warning toast
    Warned --> Warned: later runs of the same skill, no toast
    Warned --> [*]: instance reload
    Unwarned --> [*]: instance reload
```

### Composition and skill output

These have no state that outlives one call:

- Config composition (`src/v1/runtime.ts`) gives each agent or command one outcome: composed, composed with warnings, native kept, or skipped (an agent that is disabled or whose prompt is blank or not a string, or a command whose template is not a string).
- The skill output gate (`src/v1/skill-body.ts`) is a chain of checks. Every exit except a successful expansion returns the native output, with a toast unless nothing needed doing. After the metadata check it takes one of two framing branches: when the host profile has a `builtinSkillDirectory` (Kilo's `builtin`) and the metadata `dir` equals it, the body must end at the closing tag; otherwise the body must end before the base-directory and sampled-file footer. A built-in output that does not match its framing exits with the unknown-framing notice, and a profile without a `builtinSkillDirectory` never takes the built-in branch.

### TUI dialog navigation

`src/v1/navigation.ts` keeps `frames`, `revision`, `replacing` and `visible`.

- `show` pushes a frame (a root frame resets first) and displays it. Displaying increments `revision` and replaces the host dialog with `replacing` set, so the host's close callback for the previous dialog is ignored.
- When the host closes the current dialog (Escape, OK or Cancel), the top frame is popped and a microtask redisplays the parent, unless the route, client, directory or lifecycle changed or another dialog is open, in which case navigation resets.
- Back pops and redisplays the parent, or closes with fewer than two frames. `refresh` redisplays the top frame and `close` resets and clears the dialog.
- `checkpoint` captures the revision, client, path and route; picker callbacks check it so callbacks from a retired dialog do nothing.

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Showing: show
    Showing --> Showing: show child, refresh, back with a parent
    Showing --> Restoring: host closes the dialog
    Restoring --> Showing: context unchanged and a parent exists
    Restoring --> Closed: no parent or context changed
    Showing --> Closed: close, back at root, instance disposed
    Showing --> Detached: lifecycle abort resets without clearing the host dialog
    Detached --> Closed: user closes it
```

### /view-prompts load

`src/v1/tui.ts` shows a "Loading prompts" alert and takes a checkpoint. A stale checkpoint (the alert was dismissed, the viewer reopened, or the route, client or directory changed) ends silently. A failed request or a throw shows a retry menu whose Retry loads again. Success shows the root menu, and navigation takes over.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Loading: /view-prompts
    Loading --> Loading: /view-prompts again
    Loading --> Idle: checkpoint stale
    Loading --> RetryMenu: request error or throw
    Loading --> RootMenu: ok
    RetryMenu --> Loading: Retry
    RetryMenu --> Idle: Escape
    RootMenu --> Idle: Escape at root
```

### Persisted and lifecycle state

- The `prompt-composer.showBuiltins` kv value is read once per open; toggling it writes kv and refreshes. A missing kv store reads as false.
- The fixed menu and text viewer renderables go from created to focused on a 1 ms timer and are destroyed by the host or a lifecycle abort. The fixed menu then clears its focus timer and abort listener; the text viewer also removes its resize listener and keymap layer.
- The TUI plugin registers the `/view-prompts` command and a `server.instance.disposed` watcher that closes an open viewer for the same directory, and unregisters both on dispose.

## Generation 2 (OpenCode)

OpenCode runs the server plugin's `setup` once per location and again whenever the plugin or one loaded before it changes, after calling the cleanup of the previous run. All state below lives in the closure of one `setup` in `src/v2/server.ts` (server part) or `src/v2/tui.ts` (TUI part); nothing is kept at module scope, so a new `setup` starts from nothing.

The host rebuilds agents and skills by replaying every registered transform, in registration order, over a fresh base. Its own config transforms, which load agent and skill files, register after every plugin's `setup`. A transform must be synchronous and must not throw, because a throwing transform disables the plugin.

### Snippet capture and refresh

`snippets`, `digest` and `captureProblem` hold the capture the transforms and the prompt hook expand from. `refreshSnippets` captures again ([capture attempts](#capture-attempts)) during `setup`, whenever a prompt is admitted and whenever the TUI part calls the `status` RPC method.

- A capture whose digest equals the current one changes nothing.
- A capture with a new digest replaces the current one, and both domains are reloaded so their transforms run with it.
- A capture that rejects with no earlier capture leaves everything native and sets an error notice. One that rejects after an earlier capture keeps that capture and sets an error notice saying the last loaded snippets are still used. Either notice clears on the next capture that resolves.
- A refresh waits at most `REFRESH_TIMEOUT_MS` (5 seconds), so a slow filesystem cannot hold a prompt. After that it is treated like a capture that rejects, with a notice that names the time, and the capture is marked `late`.
- Only one capture runs at a time, and `capturing` holds it until a refresh has used its result. A refresh never waits for a `late` capture: while it has not settled, the refresh ends at once with the same notice, which says the read is still running, its result is used when it finishes and no new read starts until then. So a read that never ends holds one prompt only, and no other capture starts.
- A `late` capture that settles queues a check with a refresh at once, which uses its result or its error and clears `capturing`, so the next prompt captures afresh. Before `setup` has finished that check does nothing, and the next one uses the capture instead.

```mermaid
stateDiagram-v2
    [*] --> None: setup
    None --> Current: capture resolves, in time or late
    None --> None: capture rejects or takes too long, error notice, native text kept
    Current --> Current: same digest, nothing rebuilt
    Current --> Current: new digest, agents and skills reloaded
    Current --> Kept: capture rejects, error notice, last snippets used
    Current --> Late: a refresh stops waiting, error notice, last snippets used
    Kept --> Current: capture resolves in time
    Kept --> Late: a refresh stops waiting
    Kept --> Kept: capture rejects again
    Late --> Late: refresh while the capture has not settled, same notice
    Late --> Current: the capture resolves, check queued at once
    Late --> Kept: the capture rejects, check queued at once
    Current --> [*]: cleanup
```

### Transform placement

Each domain (agent prompts, skills) keeps `registration`, `active`, the last `pass`, `moves`, `limit`, `unplaced` and `moveFailure`. A pass composes every entry the earlier transforms loaded and records what it left in each (`applied`), what it could not expand (`incomplete`) and, if the editor itself failed, a `failure`; it never throws. A skill whose path starts with `skill://` exists only in the host's registry (a built-in or MCP skill, whose body may load outside the transforms); a pass records it and leaves it as it is.

`verifyPlacement` lists the domain and compares it with the last pass. An entry that holds an include marker and differs from what the pass left was changed by a later transform, so the transform is moved behind it. It runs for the `agent.updated`, `skill.updated` and `plugin.updated` events of this location, at every prompt admission and at every `status` call. The subscription delivers every location's events on a shared server, so those of other locations are skipped. Agents and skills change only through transforms in the host, so a literal marker a pass left is never taken for a later edit.

- A move registers a new transform, which the host puts last, and then disposes the earlier one. Each registration composes only while `active` names it, and `active` changes when the successor is requested, so the host never rebuilds the domain without a composing transform and never with two.
- A registration that rejects leaves the earlier transform in place and composing; `moveFailure` adds a standing warning, which says the move is tried again unless a limit holds the transform, and the next check moves it again. A registration that rejects counts as an attempt. `unplaced` is cleared before every attempt, so what the attempt leads to is reported and not a hold that has ended. A disposal that rejects leaves a registration that no longer changes anything, which is logged.
- Moves are limited for each domain by two sliding windows over `moves`: `PLACEMENT_ATTEMPTS` (3) per `PLACEMENT_WINDOW_MS` (10 seconds) and `PLACEMENT_MOVES` (12) per `PLACEMENT_CONTEST_MS` (5 minutes), so two plugins that both insist on running last cannot keep rebuilding it. At either limit the transform stays where it is, `limit` records which one, and a warning names the entries whose includes were not expanded and the limit. Neither state is final: the first check after enough moves have left the window moves the transform again.
- The host also causes moves without any contest. When a plugin listed after this one is reloaded, such as a local plugin whose source changed, the host keeps the plugins before it running and starts everything after it again, its config transforms among them, behind this one; it publishes only `agent.updated` and `skill.updated`, which cannot be told from another plugin's edit. That is why the longer limit is a window and not a count since `setup`, and why the warning names both causes and says to activate such a plugin first, by listing it before this one in `plugins` or loading it from a config directory's `plugins/` folder, which the host activates before every listed plugin: a reload of a plugin activated before this one runs `setup` again, with no moves counted. Listing it first is not always possible, since the host takes the global config's entries before the project's.
- This location's `plugin.updated` clears `moves`. The host publishes it when its set of plugins changed, which is how a contest with one of them ends.
- A pass with a `failure` is not compared: the domain keeps its native text with an error notice until a later pass succeeds.
- A check that finds cleanup has run after it listed the domain stops without moving anything.

```mermaid
stateDiagram-v2
    [*] --> Placed: setup registers the transform
    Placed --> Placed: check finds nothing changed after the pass
    Placed --> Moving: a later transform left or changed include markers
    Moving --> Placed: successor registered last, earlier one disposed or left inert
    Moving --> Misplaced: registration rejects, earlier one keeps composing, warning
    Misplaced --> Moving: next check
    Misplaced --> Placed: the later transform is gone
    Moving --> Unplaced: three moves within ten seconds, warning
    Unplaced --> Moving: ten seconds passed, or plugin.updated
    Unplaced --> Placed: the later transform is gone
    Moving --> Held: twelve moves within five minutes, warning
    Misplaced --> Unplaced: the short limit is reached, retry no longer announced
    Misplaced --> Held: the long limit is reached, retry no longer announced
    Held --> Moving: the oldest move is five minutes old, or plugin.updated
    Held --> Placed: the later transform is gone
    Placed --> Failed: the editor failed inside the pass, error notice
    Failed --> Placed: a later pass succeeds
    Placed --> [*]: cleanup
```

### Checks, notices and cleanup

- `serialized` runs one check at a time, in the order requested: a refresh or a move finishes before the next check starts. A check that throws is logged and does not stop later ones. `ready` is false until `setup` has registered everything, and checks before that do nothing.
- The standing notice is everything currently wrong: the capture problem, pass failures, incomplete includes, failed moves, unplaced entries, capture warnings and ignored plugin options. `publish` logs it and sends it as the `notice` RPC event only when it differs from the last one published (`published`), and `status` returns it to a TUI that asks, together with every problem in full. A problem in a submitted prompt belongs to that prompt: it is logged and sent once and is not part of the standing notice. `promptProblems` keeps the problems of the latest prompt with problems, with its time and session. A later prompt with problems replaces them in any session; one without problems clears them only in the same session, since subagents and other plugins submit prompts in sessions of their own. `status` returns them, without the session.
- Logging is `console.warn` and `console.error`, which reach the server's standard error and not the host's log file.
- When the RPC definition cannot be registered, `emit` stays unset and notices are only logged, with one warning saying so.
- The event subscription is opened before the first capture. If it ends with an error, a warning is logged and checks continue at prompt admissions and `status` calls.
- Cleanup aborts `stopping`: the subscription ends and queued checks do nothing. The host removes the transforms, hook and RPC registration with the plugin scope. A prompt hook still running is admitted with the snippets that loaded last.

### Prompt admission

The `prompt` session hook keeps only `promptProblems`. It waits for a check with a refresh, then expands includes in the submitted text from the current capture. Text without markers, or any text while no capture exists, is admitted unchanged. A failing include in the text itself stays as written; one inside a snippet is left out, and an absent optional one expands to nothing everywhere; text whose includes would add more than the size limit, or that would be left empty, keeps its native form; each with a one-time notice that ends with the escape syntax. When the text changed, the mentions of its attachments that follow a replaced marker are moved by the change in length, provided their offsets name their own text in the submitted prompt. The hook never rejects.

### TUI notices

`startTui` keeps the messages already shown in the `notices` memory store (`shown`), which survives a plugin hot reload and ends with the TUI, and in `showing` the notices of the toast that is still up.

- `refresh` calls `status` at start, on every `server.connected` event and when the viewer opens, and shows each returned notice that is not in `shown`. A call that rejects shows nothing: the server part may still be starting, and it sends its standing notice as an event once it is ready.
- A `notice` event for this TUI's location is always shown, so a problem that comes back is reported again; events for other locations are ignored.
- The host shows one toast at a time and a new one replaces it. A notice shown while the previous toast's `NOTICE_DURATION_MS` (15 seconds) has not passed is therefore shown together with the notices of that toast, the latest three at most; after that time a notice stands alone. A toast's text is cut to the length one notice may have, the longest notices first, and then ends by naming the viewer's **Problems** entry.
- Cleanup unsubscribes from both.

### /view-prompts

`open` in `src/v2/tui.ts` numbers each run in `opened`; a run that is no longer the latest, or whose plugin was cleaned up, stops at its next step (`left`). The host's dialog promises resolve without a value both when the user presses Escape and when another dialog replaces the plugin's, so after one the flow waits a turn and reads the host's input mode: outside the modal mode the user closed it (`back`), otherwise something replaced it (`left`). The host gives no reason for a close, so a dialog the host itself cleared also counts as `back` and the parent menu opens again.

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Loading: /view-prompts, loading alert
    Loading --> Loading: /view-prompts again, the earlier run stops
    Loading --> Idle: alert dismissed
    Loading --> RetryMenu: lists could not be read
    Loading --> RootMenu: lists read
    RetryMenu --> Loading: Retry
    RetryMenu --> Idle: Escape or replaced
    RootMenu --> List: Agents or Skills
    RootMenu --> View: Problems
    View --> RootMenu: Escape from Problems
    List --> RootMenu: Escape
    List --> List: hidden agents shown or hidden
    List --> View: entry, or a part of an oversized entry
    View --> List: Escape
    RootMenu --> Idle: Escape
    RootMenu --> Idle: replaced by another dialog
    List --> Idle: replaced by another dialog
    View --> Idle: replaced by another dialog
```

Loading first calls `status`, so the server part reads prompt files again and answers with every current problem, which the **Problems** entry shows as text; if it does not answer, the root menu says so in place of that entry and the lists show what the host loaded last. The `view-prompts` store (`showHidden`) is durable host storage: toggling it writes the store and redraws the list, and the next TUI starts with the stored value.

The text viewer's renderables (`src/text-viewer.ts`) go from created to focused on a 1 ms timer and are destroyed by the host or by cleanup; destruction clears the focus timer, the resize listener and the paging keys. The paging keys are one keymap layer for the plugin's lifetime in the host's modal mode. It has no target, because the host resolves a layer's target once, when the layer is registered; while no view is open, or the view's scroll box has been destroyed, its commands pass the key on.
