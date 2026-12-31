# Architecture

How Ted works today. History lives in git. The principles behind every change are in `CLAUDE.md`; the safety rules are in [SAFETY.md](SAFETY.md), and this file points there instead of repeating them.

```mermaid
flowchart LR
  sig["Signal<br/>signal-cli, 127.0.0.1 only"] --> msgr["Messenger interface<br/>packages/messenger"]
  msgr <--> main["main.ts<br/>who wrote? (guards, tenantroute)"]

  subgraph agent["one process, supervised by launchd"]
    main -->|"owner · group · friend"| conv["conversation pipeline<br/>ONE path for all three<br/>(conversation.ts, runoptions.ts runFor)"]
    tick["free tick, no model (heartbeat.ts)<br/>jobs: wake · dream · retention"] --> look["heartbeat look: ONE run per conversation<br/>facts from code, routines incl. the brief<br/>(look.ts)"]
    look --> conv
    conv --> caps["capability set<br/>(capabilities.ts: who she is,<br/>what is set up, the instance's switches)"]
    pre["assistant preset<br/>(words, rhythm, limits, skills)"] --> conv
    caps --> mods["tool modules (src/modules)<br/>tools · skills · connection"]
    conv --> sdk["Claude Agent SDK run<br/>(agentrun.ts)"]
    mods --> sdk
    sdk --> pol["policy.ts: the code floor<br/>never-allowed · allow · ask"]
    pol --> judge["approval judge (JUDGE_MODEL)<br/>loosens only inside the floor"]
    judge -->|"ask (chat turns only)"| appr["approvals.ts<br/>in THAT conversation's chat"]
  end

  appr --> msgr
  mods -->|"owner: claude.ai login"| own["Mailbird or Gmail · Calendar · Notion · Drive<br/>(connectors)"]
  mods -->|"friend: her own accounts"| fr["Google: one MCP server process per friend<br/>Notion: the hosted MCP server<br/>(credentialed proxy, her token only)"]
  intake["intake page (loopback + tunnel)<br/>one-time links, OAuth, saved details"] --> bao[("OpenBao<br/>tenants/id/kind/name")]
  bao --> fr
```

## Key design decisions

- **The tick is free; a look is one run.** A timer ticks every `rhythm.heartbeat.everyMinutes` of the preset (5). When a conversation's next look has come, ONE run on `HEARTBEAT_MODEL` (Haiku) reads its chat and whatever it can read, then acts within the normal rules or stays silent. The same code serves the owner, every group and every friend.
- **Code computes facts, the run decides.** Dates, "is this due" and "what was held" are computed in code and handed to the look as fact blocks. Messages to people are written by the model; fixed texts are the exception (`CLAUDE.md`, principle 4).
- **Permissions are code, not prompts.** Every tool call passes the floor, then the approval judge, then a question on the phone, in a chat turn or a look alike (a look's waits through quiet hours). The judge weighs the risk of the action itself (undoable, reaches others, costs money, wanted), not whether the run has read mail.
- **One architecture for everyone.** Capabilities decide what a conversation has; there is no owner-only copy of a feature.
- **Observable and durable.** Every decision is an event. Writes use `writeFileAtomic` (`src/core/state.ts`); a file that does not parse is moved aside as `<name>.corrupt-<time>`, never replaced by defaults. After a restart `src/conversation/replay.ts` puts what the last 30 left unanswered, in every conversation, back through the intake, through the model; if the audit log shows the run already acted, the replayed turn is told so and finishes the rest without redoing it (its journal and the judge guard against repeats). A chat turn that hits its ceiling, makes no progress for `RUN_IDLE_MINUTES` or is cut because the Mac slept says nothing and gets the same replay once (a replay that fails too ends with the one-line failure note; a usage limit keeps its own path).

## Where the data lives

One data folder (`HARNESS_DATA_DIR`, default the repo folder; owner-only, git-ignored). One module knows its paths: `src/core/convpaths.ts` (`convPaths(conv)`, `instancePaths()`, `logPaths()`); `test/convpaths.test.ts` fails when anything else spells one out.

```
<data>/
  instance/                process-wide
    layout-version         4 (another layout stops the agent, the CLIs and the intake page)
    instance.db            SQLite (WAL): spend, told, looks, payments, intake, kv
    tenants.json  registrations.json  intake/  notion-client.json  card.disabled  retention.json  shore/  browse/
  conversations/<convId>/  ONE folder per conversation, the same shape for everyone
    messages.jsonl         history, size-bounded, append-only
    notes/  notes-backup/  its notes (MEMORY.md and pages, one folder level) and the dream's snapshots
    assistant.db           SQLite (WAL): its small mutable state
    search.sqlite          its search index (a cache, rebuilt when wrong)
    files/                 the files Ted holds for it (file<N>/<name>: mail attachments, saved pages, workbench outputs, what the person sent), swept after 30 days
    voices/  tenant.json  meta.json   cloned voices; a friend's overrides; a group's id and name
  logs/                    audit.jsonl  agent.log  signal-daemon.log  launchd stderr files
  state/                   installed software with baked-in paths: openbao/, tts-qwen/
```

- **The convId** is `owner`, `friend-<tenant id>` or `group-<first 16 hex of sha256(group id)>`. A raw group id or phone number is in no path and in no key of a process-wide file (only a group's own `meta.json`). `convIdOfKey` maps the pipeline's queue key (`owner`, `tenant:<id>`, a group id) to it.
- **Same files for everyone.** A feature finds its file with `convPaths(conversation)` and its state with `convDb(conversation)`, never by asking what kind of conversation it is.
- **File tools.** The owner's chat may read only her notes, her history and three logs (`readableData` in `src/policy/policy.ts`); `instance/`, `state/` and every other conversation's folder stay shut. The rule is one for every run: the file tools reach the conversation's own `notes/`, and `Read` also the data folders when the run holds `login`.
- **Forgetting** (`npm run forget`, `src/conversation/forget.ts`) deletes the folder, the conversation's notice keys, voice-note audio and, for a friend, her OpenBao items.

### assistant.db

A conversation's small mutable state is one SQLite file opened through `src/core/convdb.ts` (`convDb(conv)`, over `src/core/db.ts`: WAL, 0600, numbered migrations in `CONV_SCHEMA`). A store asks for its own conversation's connection, so a query cannot reach another conversation's rows (`test/convdb.test.ts`).

| table(s) | holds |
|---|---|
| `session`, `dream`, `quiet`, `reset` | the resumed SDK chat session, cost, what it was shown; the dream's day; `/quiet`; the mark after a damaged file was replaced |
| `held_posts` | posts held for quiet hours (newest 30) |
| `mail_decisions` | the looks' last decision per inbox mail: archive, keep, task or draft, with the reason (newest 2000) |
| `meetings`, `meeting_calls` | upcoming meetings the look recorded, prep state |
| `routine_runs` | last period of each routine (a routine note), keyed by the note's file name |
| `items`, `task_events`, `reminders` | tasks, append-only history, claimed reminders |
| `told` | what was told once (or once a day, or at most every N) about this conversation, e.g. a group member told that a reminder said in the group is the group's (`core/told.ts`) |
| `voice_*`, `friend` | voice notes received; a friend's bookkeeping |

- **Adding state is one migration:** append a step to `CONV_SCHEMA` (the steps up to version 22 were collapsed into one baseline that creates the current shape; a file older than it is refused with `OlderSchemaError`), write a small store over `convDb(conv)`, and add a rule to `src/heartbeat/convretention.ts` if the table can grow without bound or is keyed by something that can go away. Older code refuses a newer file (`NewerSchemaError`).
- **Damage.** Every open runs `integrity_check`. Only the agent reacts: it writes `assistant.db.damaged`, sets the file aside and starts a fresh database. Chat keeps working; that conversation's background work is refused (`mayRun` answers `damaged`) and the owner is told once a day (`noticeDamaged`). `npm run doctor` fails until `npm run convdb -- accept <convId>`.
- **Stays a file:** `messages.jsonl`, `notes/`, `voices/`, `tenant.json`, `meta.json` (a group's identity must survive a set-aside database) and the `search.sqlite` cache.

### instance.db

Process-wide records are one SQLite file, `instance/instance.db` (`src/core/db.ts`, schema in `src/core/instancedb.ts`), shared by the agent and the intake page.

| table | holds |
|---|---|
| `spend` | one row per charged run: time, local day, convId, payer (`login` or `key`), kind, dollars; the budgets are sums over it (`src/core/budget.ts`) |
| `told` | when each notice was last told, by key, and whether it was told once for good: the one record of "told once / once a day / at most every N" (`core/told.ts`; the instance-wide use is `notify.ts notify`) |
| `looks` | one counted row per heartbeat look, no words (`looks.ts`) |
| `payments` | one row per status change of a card payment, never deleted (`modules/browse/payments.ts`) |
| `intake` | per tenant and purpose: when a form was stored (names and lengths), when a connection stopped working |
| `kv` | last tick, connectors the last run saw, tool names seen, the welcome state |

- **A ledger is never reset.** A damaged `instance.db` makes the agent start degraded (`ledgerDamage()`): chat works, every budget reads as spent, so background work, browse and friends' runs are refused and no card is opened.
- **Stays a file:** `tenants.json` (repaired by hand), `registrations.json`, `intake/` (a rename is the single-use guarantee), `card.disabled` (a kill switch that must work when everything else is broken). The pause is a `paused` row in `kv` that fails safe (unreadable = paused).
- **Retention** (`src/heartbeat/dbretention.ts`): `looks` and `spend` older than 400 days, stale `told` marks (never a `once` one); payments only by `PAYMENTS_KEEP_YEARS` (0 = never).

## The run model

**One pipeline.** `createPipeline` (`src/conversation/conversation.ts`) serves the owner's chat, every group and every friend. A `Conversation` is plain data from `owner()`, `group(id)` or `tenant(id)`: kind, target, log, notes folder, delivery data. Everything else is shared, and the few differences on the way in are one table (below).

**One agent, two facts.** A run is made of two independent facts (`src/core/runkind.ts`), never of a "source": `who` (the owner's conversation, a group's, a friend's `tenant`, or the `browse` worker a run starts; derived from `Conversation.kind`) and `attended` (someone waits in the chat for the answer). Tools, skills, isolation, the code floor and the asking all follow from these two plus the conversation's capability set; nothing asks what started the run or whether it is "the owner". The audit log keeps a label for who acted (`auditSource`: `chat`, `group`, `background`, `browse`), a name for the log only.

**One builder.** `runFor(conversation, trigger, inputs)` (`src/run/runoptions.ts`) builds the `RunOptions` of every run: a chat turn of the owner, a group or a friend (`trigger` `message`), a look of any of them (`look`) and the warm process (`prepare`). Tools come from `toolsFor(capabilitiesOf(conversation), kind)`, skills from `skillsFor`, the persona from the conversation's kind, the limits from the preset (`test/runoptions.test.ts`). `runConversation` and `runLook` (`src/run/agent.ts`) both end in one function, `runTurn`: the conversation's session for the trigger, the options, the context told in front of the message (what is set up, the facts of `factsFor`, each only when that session was not told it already; for a private chat turn also the lines other runs posted into the chat since the session last saw it, `chatTurn` in `src/run/chattail.ts`) and the trigger's own message.

What a message and a look differ in is one table, `TRIGGERS` in `runoptions.ts`, and nothing else branches on the trigger (delegation is not a row: both may delegate, below):

| | message | look |
|---|---|---|
| model | `HARNESS_MODEL` (Sonnet) | `HEARTBEAT_MODEL` (Haiku), effort `high` |
| session | the conversation's chat session (`session`), resumed | a fresh session every time, none saved (continuity is the shared context: facts, chat tail, journal, its own posts) |
| message | the person's words (quote, pictures, documents) | "Background check at HH:MM, nothing new from X", why it is due, the routines due, and the last 40 chat lines |
| attended | yes | no |
| JSON for code | none | `nextCheckMinutes`, `triage` (a look speaks only with the send tool; its final text is never posted) |

- `RunOptions` (`src/run/agentrun.ts`) carries `kind` (who and attended), the prompt, the session (`freshSession` for a look), the notes' way in, skills, tools, model, caps, `provenance` and experts.
- **What `attended` changes** is a field of the manifest row (`attended: true | false`, `src/policy/toolmanifest.ts presentFor`), pinned in `test/fixtures/manifest-rows.json`: reads are never removed (a look has `find_person` and `search_logs`). For a message: tenant administration (a look has the task edits like a chat: they are free of the judge and journalled). `note_upcoming_meetings` is not attended-gated: any run whose capability set has the calendar has it. Every other tool, `draw`, `voice`, `send`, weather, browse, the connectors, `WebFetch` (owner only), follows the capability set in both. An unattended run asks like a chat turn (approvals, below) and the browse worker of a look is unattended too.
- A conversation has one session, its chat: it resumes between runs and is compacted in the background after 5 of quiet (`src/run/chatsession.ts`). A look resumes and saves none, and marks nothing in the chat session.

**Capabilities** decide tools, skills and loops. `capabilitiesOf(conversation)` (`src/policy/capabilities.ts`, derived in `src/tenants/capabilityset.ts`) is a set of `CAPABILITIES` (`src/tenants/tenants.ts`) and is never stored.

- The owner has all. A friend has all but `OWNER_ONLY` (`profile`, `card`, `admin`, `drive`, `login`). A group has the fixed `GROUP_CAPABILITIES`.
- Every later step only takes away: nothing unless the person is active; less what is not set up (`mail`, `calendar`, `google` need the Google OAuth client, `notion` needs `INTAKE_BASE_URL`); less what the instance switched off (`DREAM`, `WAKEUPS`).
- Manifest rows name their gating capability (`cap`) and where they exist (`attended`, `who`); `toolsFor(capabilities, kind)` is what exists for the run, the owner's included, and `classify` denies anything outside it. Private skills (brief, mail, calendar, setup, routines) are the login's alone (`skillsFor(caps)`: whoever holds the `login` capability, which only the owner's conversation can, loads the whole plugin). There is no per-tool owner flag: a tool follows its capability, and every claude.ai connector row also needs `login`, so `NEVER_FOR_ISOLATED` (a hand-written net in the tests) holds without a second mechanism. WebSearch and WebFetch belong to every conversation; a public page opens freely. `login` is also what a run reads for everything the instance's own Claude login brings (`runCapabilities(kind)` for a run that was not handed its conversation's set): the connectors and user settings (`buildOptions`: `strictMcpConfig`, `settingSources`, the hidden connector tools, the connector record), the browse mode with her profile and card, the audit label of a look, and in `classify` the tools the manifest does not know (they ask her, never deny) and the data folders. There is one derivation of a run's tools, `toolsFor(capabilitiesOf(conversation), kind)`, for every conversation; the browse worker alone has its own fixed set (`browseTools`). `test/runidentity.test.ts` pins the tools, skills and verdicts of every kind of run.

**The preset** (`assistants/<name>/`, default `ted`, `ASSISTANT_PRESET`; `src/core/preset.ts`).

- `preset.json` holds the rhythm (tick, day interval, quiet hours, dream), the run limits (one set for every conversation: the owner, each group and each friend), the expert and the core skills.
- `persona/*.md` holds every prompt as a template filled by `src/run/persona.ts`. One builder (`systemFor`) renders the same templates for the owner, a group and a friend, and an expert gets the same capability rules: `identity.md` (who, style, and the privacy lines of someone else's chat), `capabilities.md` (skills, approvals, honesty, the untrusted-content rule once), `shared.md` (memory, learning from corrections, looking things up), `routine.md`, `tasks.md`, `background.md` and `delegate.md`. A conversation differs only by data: its capabilities, who it is, and the closed list of differences. The mail provider's words for drafting and sending are data on its module (`MailSlot.chat`), filled into one sentence.
- **Style is per conversation.** The shared persona preset (`identity.md` "Style", `personality.md`) holds the defaults everyone starts with, emojis included. A conversation's OWN `style.md` (one rule a line, in its own notes folder, written by Ted through chat: `shared.md`) overrides them: `styleLines(now, conv.notesDir)` reads it and `systemFor` renders one block, "This conversation's own style notes (they override the defaults above)", the same for the owner's chat, a friend's, a group and a friend-sponsored group, and for the expert it briefs. The gate reads the group's own page into its per-look prompt, never into the shared spare process's system prompt (`gate.ts`). Nothing crosses: what Ted saves in one chat never reaches another, and what a page says is used as written (it grants nothing: the code floor and the judge gate every action). A friend's own `persona` words from `tenant.json` come after it.
- **Notes never leave their chat.** Every reader of a notes folder (`readNotes`, `readIndex`, `indexText`, `styleRules`, `writeIndex`, `forgetNote`, `walkNotes`, `isNotePath`, `withinCaps`) takes the folder as a required argument; none defaults to the owner's. Each run, look, expert, gate, judge block, dream and search is handed its own conversation's folder, and `test/notesisolation.test.ts` checks four conversations side by side for markers that must not cross.
- A preset changes how Ted talks and when it wakes, never what it may do: policy, the approval path, isolation and payments stay in code.

**Who pays and may it run** (`src/tenants/payer.ts`). `mayRun(conversation, what)` answers a `Payer` or a refusal (`paused`, `inactive`, `no-key`, `cooldown`, `damaged`; never for money) for every model call.

- The owner and groups pay with the login; a friend with the instance key `TENANT_ANTHROPIC_API_KEY` and her own spend rows; the judge always with the login. Spend only warns the owner (`DAILY_BUDGET_USD` and `INSTANCE_KEY_DAILY_USD` are the first warning levels, then every $5 more; `warnSpend` in `src/core/budget.ts`), it never pauses or refuses.
- After a usage-limit refusal `src/core/cooldown.ts` pauses that payer's background calls; chat turns never wait.

**Run gate and lease.**

- Every model process takes a place in one gate (`src/core/rungate.ts`, `MAX_CONCURRENT_RUNS` 3). Chat turns, looks and small helper calls (judge, gate, language check) never queue; dreams wait. Only the start of looks after a restart is spread out (`startupStagger`).
- A look never starts while a turn of its conversation is settling, queued or running (`Pipeline.busy`). A message that arrives during a look overtakes it (`preempted`, mail not marked seen; it is booked to run again once the conversation has been quiet for 3 minutes, `recordCalledOff`, instead of at the normal rhythm) unless it waits on an approval or would starve it (`preemptible`). `/stop` reaches looks too.
- Ceilings (`src/run/ceiling.ts`): every run of a conversation, a look included, 40 minutes (`RUN_MAX_MINUTES_CHAT`), and 5 minutes with no progress in its stream (`RUN_IDLE_MINUTES`; a browse run it started counts as its progress). Approval waits do not count.

**Delegation** (`src/run/delegation.ts`). Every run, a chat turn of the owner, a group or a friend and a look alike, may delegate what needs judgement, careful wording, research or several steps, or a task that means reading a lot (to keep its own context small), to an expert. The caller picks the model by agent type: `expert` (Sonnet, `preset.json`) or `expert-opus` (`OPUS_MODEL`, for hard reasoning or high-stakes writing only); `expert-<skill>` is a skill's variant, on the model its `delegate: sonnet|opus` names. One instruction text (`persona/delegate.md`) is part of every conversation's system prompt, so chat and look prompts stay identical. In a look (a small model) only mechanical work stays with the look; anything posted beyond a line, any web search and any written piece goes to the expert.

- A PreToolUse hook allows only these agents, at most two per run, no nesting, always in the foreground, a per-call `model` override dropped. A chat turn that delegates waits for the expert (the reply comes after; typing keeps showing), bounded like any run by `RUN_MAX_MINUTES_CHAT` (40) and `maxBudgetUsd`, which cover the subagents; a friend's experts pay on her ledger and the instance key as her turn does.
- The builder gives every run the Agent tool and the `agents`. An expert's calls pass the same `canUseTool` as its run's (floor, judge, and the person's question in a chat turn, the skip in a look).

**Group gate** (`src/conversation/gate.ts`). For an untagged group message one tool-less Haiku call decides whether to act, once per settled burst. Tagged or quoted messages, the owner's chat and a friend's chat are always answered.

**One intake, one table of differences.** Everything that arrives for any conversation, a message (text, voice, picture, file), an edit, a deletion or a reaction, goes through one function (`handleIncoming` in `src/conversation/intake.ts`) and one ordered chain. There is no owner path and group path: a feature is a step of the chain, so it exists for every conversation unless a row of the table or the conversation's capabilities say otherwise (the intake-side twin of "one builder" above).

| step | what it does |
|---|---|
| 0. door | hidden characters out, a long message read whole, vouch (a group we cannot vouch for gets nothing), read receipt, voice, picture and file made usable; an edit is checked against its original (author, unchanged) |
| 1. record | the line goes into the conversation's log first (`Extra.addressed` marks a line that was meant for the assistant) |
| 2. commands | code only, before any model: `/card off`, `/stop`, `/quiet`, `/tasks`, `/pause`, `/status`, `/today`, `/resume`; each needs a capability (`ownercommands.ts` `NEEDS`) |
| 3. approval answer | a message, quoted reply or reaction answers a question open in this conversation; consumed, never run |
| 4. declined | a new message lets a declined action be asked for again |
| 5. burst | a message that is for us calls off a running look; settling pause; one turn for the burst (`queue.ts`) |
| 6. answer | `decide`: is anything to be said? |
| 7. turn | `turn`: one run, delivered by `delivery.ts` |

An edit skips 2 and 3 (never a command or an approval answer). A reaction takes the same road (vouch, approval, record, overtake), then the kind's own `react`; a reaction or quoted reply to the assistant's own message is addressed to it in every conversation, so a group answers it without the participation gate (one on someone else's message is chatter). **Replay** joins at step 5: the lines a restart lost are read from the log and sent through the same burst, decision and turn.

The only per-kind differences are the rows of `WAYS` next to the chain in `intake.ts` (a private chat is the owner's or a friend's, `conv.direct`):

| row | private chat | group |
|---|---|---|
| who may do what | commands by capability: the owner has all, a friend all but `admin`/`card` | the group's capabilities: `/stop`, `/quiet`, `/tasks`, no owner commands |
| the answer (`forUs`, `mayAnswer`, `decide`) | always | when addressed (tagged or quoted, then sticky for 30 minutes), else when the gate says act; not while paused |
| who is heard (`everyone`, `vouch`, `optionalPictures`) | every sender gets a read receipt and a reason for an unusable voice message or picture | only someone who spoke to us; the group's sponsor (the owner, or an active friend whose capabilities allow groups, recorded on the group) must be a member; a picture is opened only when it can be answered |
| history (`recorded`, `say`) | `owner`, the words as written | `member`, each line starts with its speaker |
| the turn (`turn`) | the burst's messages as one prompt; a reaction is a quiet turn of its own | the group's recent log, fenced, with the addressed message named; a reaction is chatter like any other |
| delivery (on the `Conversation`) | `target` none or the friend, no forced thread | `target` the group, `threadAlways` |

A new difference is a new row (with the owner's approval), never an `if` in a step. The remaining `kind === "group"` branches are outside the intake: delivery and notices, the group's shared notes, the dream, budgets and the audit label.

**Messages in and out.** `src/conversation/intake.ts` handles pictures, documents (PDF, text, audio via whisper), long texts, edits, deletes and quotes, as above.

**PDFs.** One mechanism for every source (a web link, a mail attachment, a file sent in the chat), in every conversation (the `chat` capability). A PDF of at most `PDF_WINDOW_PAGES` (20) pages is read whole, as a document block (the PostToolUse swap in `agentrun.ts`). A longer one is never handed over whole (the API takes ~100 pages at thousands of tokens each): the run gets its facts (name, pages, size, outline with page numbers, how many pages have text) and calls `open_file` again with the file id and either `query` (a free, local, case-insensitive search of the text extracted once per file per turn: up to 15 pages with snippets, fenced as data) or `pages` ("12-18", at most 20 pages), which returns a document of only those pages so charts and tables are seen. A scanned PDF says it has no text layer. A long PDF sent in the chat becomes `file1` with that summary appended to the message (`keepLargePdfs`). Web addresses are https only, with the browse worker's public-address rules (`addressProblem`, `publicAddresses`) at every redirect, the connection pinned to the checked addresses, and the Signal 20 MB cap while streaming. Files live in memory for the turn only.

- A settling pause folds a burst into one turn (`queue.ts`, 2 seconds).
- A message that will be answered (it passed the intake: for a group, the gate said yes; not a continuation or a reaction) while the same conversation's chat turn is still running asks that turn to stop at the next tool call the model asks for (`src/run/interrupt.ts`, `intake.ts` settle, `cuttable` in `agentrun.ts`): the call is denied, never run, with the SDK's `interrupt` flag, and the turn ends. It is cut only when no other call is in flight (so no approval question, payment or browse step is open), never in the middle of a final answer (a turn that asks for no more tools simply finishes), at most once per turn, and not a turn that began because of a cut. In a group only the person the running turn is answering cuts it. The session keeps what was done; the message is the next turn on it (burst-merged with others) and, when that turn has a real message, the run is told by one code fact that the turn before was cut short (dropped if the message was deleted or replaced). The SDK's interrupt marker after our denial is what marks the cut; any other error stays an error. The message never enters the running turn, so it is neither lost nor answered twice. Looks are not cut (they give way, `queue.ts` lease).
- Delivery is one function in `conversation.ts` (`[[silent]]`, `[[voice]]`, `[[react: 👍]]`, retry in `outbound.ts`); the `send` tool uses it mid-turn.
- A voice reply has one deadline that grows with its length (`voiceDeadlineMs`: a cold start, the generation, the hand-over); on expiry it goes out as text. A turn answering a voice note pre-warms the voice server when it starts (`delivery.ts`).

**Messenger.** The app talks to one `Messenger` interface (`packages/messenger`) and loads the platform named by `MESSENGER` (default `signal`, `packages/signal`). Every adapter passes `messengerContract`. A lost connection exits the app and launchd restarts it.

## The heartbeat look

A look is a conversation's only proactive path (`src/heartbeat/look.ts`, started from `src/heartbeat/wake.ts`).

**The tick** (`src/heartbeat/heartbeat.ts`). Every `rhythm.heartbeat.everyMinutes` (preset) a free timer starts independent jobs, each in its own try/catch: `wake`, `dream` (`dreamTrigger`) and `retention` (`retentionTrigger`, once a day from 03:30). It writes the `heartbeat` row of `kv` for `npm run doctor`. Each `wake` tick, for the owner, every vouched group and every active friend:

1. Damage notices (`noticeDamaged`); idle databases are closed. At start, a damaged ledger, an unreadable friends list and open registration requests become facts for the owner's next run (`notify`, at most daily; the fixed line only if the store cannot keep the fact); no card is re-sent.
2. Reminders (`fireReminders`): every conversation with tasks and a database, whatever its look switches say.
3. Held posts of a conversation with no look are dropped (`dropUnreachable`).
4. Quiet compaction of a grown, quiet session; meeting claims (`claimPreps`).
5. The look, if the conversation has `heartbeat` and `wake`. The first look after a start waits a random time within the tick interval (`startupStagger`; the owner's waits none).

**A sleeping Mac.** The tick compares the Date clock with a monotonic clock (`sleptFor`). On a sleep it aborts looks in flight and starts jobs after a 20 s settle; a look cut off by a sleep is a `failed` row, neutral for the failure tracker, due again at once.

**Is a look due?** `lookDue` (`src/conversation/ledger.ts`): the next look the model chose has come, something was said or a note changed. Also due: held posts that can be handed over, a claimed reminder, a claimed meeting, a routine whose time has come (`routinesWaiting`, the planner's own "due now"; the tick asks, no timer).

- `hasSomethingToLookAt` (`src/run/scope.ts`) wants the capability `mail`, `calendar` or `notion`, or an active note; otherwise no model call is made.
- Then `mayRun` must allow it and the conversation must not be busy.

**What a look is told.** The standing instruction for what to do on its own when woken (what to read, mail triage, tasks, meetings, quiet hours, delegation, what to write) is part of every conversation's one system prompt (`persona/background.md`, appended by `chatSystem`, `groupSystem` and `tenantSystem` from the capability set via `lookerOf`), so a chat turn and a look have the same prompt and the cache holds. What changes per look is the message (`persona/heartbeat.md`, `lookInstruction`): the clock and zone, the last check, the quiet window, why it is due and the routine facts, followed by the chat tail.

- The message is also the judge's standing provenance, so it holds no mail and no chat.
- A look speaks to people ONLY through the `send` tool (its own calls and its expert's: the same sink, the same quiet-hours gate, and `urgent` is the tool's argument); what it writes after its last tool call is private and never posted. Its JSON holds only what code needs: `{ nextCheckMinutes, triage? }`; the next look is clamped to 10..60 minutes (`clampLook`). **Words that were not sent:** a look that ended with words in its final text and sent and held nothing (a silent marker, JSON or nothing is no words) hands them to the conversation's next look as a held post with `why = unsent` (`keepUnsent`, `src/heartbeat/notices.ts`): "written by your last check but never sent, so nobody has seen it". They wait exactly like quiet-held posts (nothing at night; due at once when quiet is over), are handed once (`done` settles only the rows it was handed; rows are inserted, never rewritten), and are told as never sent. A look that was itself handed unsent words hands none over, so a chain ends after one step; any other look does, so two different losses in separate looks both reach a next look. The reminders such a look was handed stay claimed for the next look instead of being folded. Each loss is an audit row (`wake`, `unsent`, with the length and whether it was kept) and a log line. **News while it ran:** when the person wrote while a look that has only read was running (and the guard let it go on), its first `send` is not sent and says so; the second goes out (not for a due routine: it was asked for at that time). An expert that sent its message and then failed leaves the routine delivered, as the person has it (`look.ts`, the gate).

**A look starts fresh.** Every look is a new SDK session (`freshSession`, `TRIGGERS.look.fresh`): it neither resumes nor saves one, and the chat session is never touched by it, not even to drop it. It is told the full context, the notes index, the facts and the chat tail every time. Continuity comes from the shared context (facts, chat tail, journal, its own posts). An earlier design resumed one Haiku session per conversation and its later looks answered from their memory of earlier checks without opening the inbox.

**Facts handed to the run.** One builder, `factsFor(conversation, now, "look" | "chat")` (`src/heartbeat/facts.ts`), gives the look and every chat turn (owner, friend, group) the same facts for their conversation, so the same agent answers whichever run comes first. The run decides what to say, in Ted's voice. Both are told by the same function (`runTurn`, `src/run/agent.ts`) in front of the trigger's message, a chat turn only when its session was not told it already, a look every time; a look's experts get them too; a chat turn's come from the provider registered by `wire()`.

| fact | built by | handed over |
|---|---|---|
| the conversation's own posts of the last 7 days; tasks added on their own in the last 24 h; the owner's own looks failing (2 or more in a row: count and last cause from the `looks` table) | `ownPostsBlock`, `tasksFacts`, `failingLooksFact` | information, not claimed; a chat session is told only when it changed |
| held posts (quiet hours, `/quiet`), and system status for the owner (`notify`) | `takeHeld`, `heldBlock` | when quiet is over; deleted only when the run ends well; each shows its age, the look judges; at most 30 are kept |
| reminders due | `waitingReminders`, `reminderFacts` (and the trigger line, `reminderWhy`) | claimed by the tick; settled when a look ended well: told if it said something (or held it), only marked if it stayed silent; a failed or called-off look leaves them for the next |
| meetings claimed for prep | `waitingMeetings`, `meetingFacts` (and the trigger line, `meetingWhy`) | `PREP_MINUTES` before the start; told when the run said something |
| routines, skill or note: status (due, running, delivered with the time, skipped, next); notes whose `when:` cannot be read | `routineStatus`, `scheduledIn` | every run, as information; only the look acts: `routineFacts` puts the due one in its instruction (a skill: it delegates to the expert; a note: it does it or delegates) |
| a product update (`updates/<date>-<name>.md`, with an optional picture) | `nextUpdate`, `updateFact` (`src/heartbeat/updates.ts`) | a look only, and only one with no other claimed fact or due routine; to chats that have the feature and began before its date, outside quiet hours and `/quiet`, one a day, for 30 days; a `told` mark once the look sent something, so a look that failed or sent nothing leaves it for the next |
| welcome (`welcomeStart` marks a fresh data folder in `kv`) | `takeWelcome` | the owner's first run, once ever |

- **At most once.** What a run takes is pending in memory while it runs, so a chat turn and a look never get the same reminder, meeting, held post, change or routine. `done` settles it when the run ends: a look as before (held posts when it posted or stayed silent; reminders when it sent something, or held and the item is not urgent, and left claimed for the next look when it only wrote words; a prep only when it posted, a skill routine only when its expert came back, a routine note when the look posted, sent or acted). A chat turn counts as having told when its reply carries words; a `[[silent]]` or reaction-only turn, or a failed one, settles nothing and leaves the facts for the next run (the fallback line for a reminder still comes after 30 minutes).
- **Routines are the look's.** A chat turn sees their status, notes included (so it can answer "did my brief go out?") and never starts or records one; starting, `routine_runs` and settling stay with the look.
- **The expert.** What the look is handed (these facts and the chat tail it reads) is appended by code to every brief it gives an expert (`delegationHook`'s `context`, `expertContext` of the look); the approval judge still reads only the look's own brief In a look the context also says it is a background check (`persona/checkexpert.md`): the expert sends its finished message itself with `send` (same sink and quiet-hours gate as the look's own sends, so it counts as `sent`) and answers the look in one line; in a chat turn it returns the message and the turn answers (the one answer-format difference of the two).
- **Prompt cache.** The claimed facts and the information facts are each told to a chat session only when their text differs from what it was last told (`src/run/turncontext.ts`); the system prompt stays stable.

**The inbox.** Every run of a conversation with mail is handed the same fact (`factsFor`, a status block): the last decision of a look for each mail it considered, with its age and reason; a mail not listed is new. The run lists the whole inbox with its own mail tool (read and unread) and re-judges every conversation in it, starting from that decision. A look reports one decision per mail it newly decided or changed in the "triage" part of its answer; code writes them into `mail_decisions` (`src/tasks/maildecisions.ts`; the judge's outcome for an archive comes from `triage.judged` in `permissions.ts`) and a `keep` also to the journal (category `triage`; an archive, task or draft is journaled by its own tool call); an archive that was allowed removes the row.

- The default is to archive unless the mail needs the owner; the owner's triage notes win.
- `ARCHIVE_MAX_PER_RUN` (25) caps archives per run (`src/modules/archivecap.ts`). Archives are journaled with the mail's id and reversible (`npm run restore <id>`, or ask Ted in chat to bring it back).

**Quiet hours** (`src/heartbeat/notices.ts`). A post inside the quiet window (`QUIET_HOURS`, 22:00-07:00 by default, in the conversation's zone), or during `/quiet`, is held (`submitPost`) unless the run passed `urgent: true` to `send`; a post of a look running a due routine ignores the window, not `/quiet`.

- Code never rewrites a held post. There is no fixed text to the owner. Every system matter (the shared key, the spend warnings, a damaged database) is a fact for her next run (`notify`, `src/core/notify.ts`): the model says it in its own words, and its rule (once, per day, every N ms) throttles how often it is raised.
- People Ted cannot run a model for right now (a spent day, a cooldown, no key) get a short fixed line from ONE table, `refusal(reason, audience)` in `src/tenants/errors.ts`, the same for a group and a friend and throttled by the same `notify` (`refusalOnce`: a ceiling once a day, a cooldown or a missing key every `TENANT_NOTICE_MINUTES`). A run that merely failed (timeout, connector, other) gets one line for a group or a friend, "⚠️ Something went wrong, try again." (no cause: the log and `npm run doctor` say it); the owner's own failure notices keep their text because they end with the one step she must take.

**Learning cards** (`src/cards/`, `src/modules/cards/`, capability `learn`, skill `cards`). Every conversation (the owner's, a friend's, a group) has one deck in its own `assistant.db`: a card is any fact (front, back) filed by the model into one topic ("Spanish"); `learner` is null for a card everyone in the chat learns or a member's name for a personal one. Progress is per learner (`card_progress`, scheduled by FSRS (`src/core/fsrs.ts`): `stability`, the days until the chance to remember the card has dropped to 90%, which is also the wait before it is due again, 180 days at most, and `difficulty` 1 to 10; an answer changes both by the time since the last one; due as a local day in the conversation's zone; a private chat has the one learner `''`), every answer is an append-only `card_reviews` row (source `chat` or `web`; kept two years by the conv-db retention rule). Cards are archived, never deleted. Code computes what is due (due cards first, then new ones, both shuffled so the topics mix) and the streaks; practice ahead of time (a card not yet due) needs no rule of its own, a right answer adds little when hardly any time has passed; people and the model see five levels of how well a card is known (shaky under 7 days of stability, learning under 21, good under 60, strong under 180, mastered; the dots on the page), and good or better counts as well known; the page practises ahead, least known first, when nothing is due or new; the model decides what to ask, marks answers by meaning and calls `review`. One MCP tool, `cards`, with an `action` (list, add, edit, due, review, link) keeps the context small; it is free of approvals, an audit record per call. The practice page's link is a 128-bit token kept in plain text in the conversation's `page_link` (so the same link can be posted again) and as a sha256 in the instance's `page_links` (`src/core/pagelinks.ts`, shared with the task page); `renew` revokes the old one. The public address is `INTAKE_BASE_URL/learn/<token>`; without it the tool says the page is not set up. The page is served by the agent (`src/modules/cards/cardspage.ts`, `page.html` read once at start-up) on `127.0.0.1:CARDS_PAGE_PORT`, published by the tunnel at `/learn`: `GET /learn/<token>` (the page; its inline style and script are allowed by CSP hashes computed at start-up), `GET .../state[?learner=&new=1]` and `POST .../review` (in a group, `pick: true` and the names to choose from: the members the chat log knows (the speaker of its member lines) merged with the learners; a named learner outside that list is refused with 400 unless the person typed it as new, so nobody is ever graded as someone else; a private chat has the one implicit learner) (JSON). It reads and grades only the conversation the token opens; each web review is an audit record with ids and counts only. **While Ted cannot be reached** the page still works: the shared service worker keeps the page and the shared outbox the answers ("The web pages of a conversation"), and the page keeps each deck it showed in `localStorage` and schedules with the source text of the same `fsrs` function, which the server puts into it. An answer carries its time (`at`), so it counts for its own day, is recorded once however often it is sent (`hasReview`), and does not move a card that was answered since. A card that is gone is 410 (the page drops the answer and says so), a database under repair 503 (away).

**Routines** (`src/tasks/routines.ts`, `src/modules/tasks/routinelist.ts`). One mechanism for everything the assistant does at set times: a routine is a name, a repeat rule (`src/tasks/repeat.ts`, the grammar tasks use) and what to do. Code computes "is it due" and "was it done"; the model does the work. There is one source, the routine note; no skill schedules itself.

- **A routine note.** A person asks in chat ("every Monday at 9 summarise my week", "every morning at 8 send Mara a pep talk") and the model saves `routines/<slug>.md` in that conversation's notes: front matter `when: <repeat rule>`, body the instruction. Owner, friends and groups all can, wherever the conversation has a look (`heartbeat` and `wake`; the persona says so only there). A write of such a note is answered at once by a `PostToolUse` hook (`routineNoteReply`): how the schedule was read and when it runs next, or that the `when:` line cannot be read and the routine will never run; an unreadable one is also in every run's status and `npm run doctor`. The dream never touches `routines/`. At most 20 per conversation. The daily brief, the evening wrap, the weekly review and the stay prep (`routines/stay-prep.md`, `every day at 08:00`: keeps `whereabouts.md` current and does "Before a stay" for a stretch with something waiting; silent otherwise) are such notes too (`routines/daily-brief.md` with `when: every day at 07:30` and the body "Run the ted-personal-assistant:daily-brief skill and deliver the brief as it says."; the evening wrap and the weekly review likewise, `every weekday at 18:30` and `every fri at 16:30`): the setup skill offers them and writes them with the time the person chooses, "send the brief at 9" edits the note's `when:`, "no evening wrap" forgets it.
- A repeat rule may end with an IANA zone (`every day at 08:00 Europe/Zurich`, `src/tasks/repeat.ts`): the planner, the status lines, `/status` and the doctor then use that clock and name it; without one the conversation's zone applies. An unknown zone makes the rule unreadable.
- `scheduledIn` lists a conversation's routine notes; `planRoutine` says waiting, due, running, done or skipped from `nextInstant` in the conversation's zone (wall time across clock changes) and the `routine_runs` record, keyed by the page's stem (`routines/pep-talk.md` is `pep-talk`). At most one run per occurrence (the slot's date); a run `started` for 45 minutes is dead and retried once. A Mac that slept through the time still owes the occurrence until the routine's next slot begins (a newer slot supersedes it, so one run per period); the look is told how late it is and the run decides to do it, do a version that fits the time, or skip it (its expert sends nothing, the routine counts as done and an audit row `routine finished-unsent` counts it). A run that failed twice is given up: that is system status and no chat message, the record, `/status` and the doctor show it, and the next look that delegates a routine gets one fact line to put into a brief, once (`routineFacts`). A routine first seen after its slot owes nothing for it, and an interval counts from the day it was first seen. Editing a note's `when:` takes effect from the next occurrence: what ran today does not run again today.
- One routine per look. Every due routine is delegated the same way: to the general `expert` (or the `expert-<skill>` of a heavy skill the note names) with a brief holding the note's instruction (the look is the cheap triage layer; the expert loads the skill, writes, searches and drafts, and sends its finished message itself). Code adds the number of open approvals when there are some, and for a note that names the daily brief the mail provider's delivery sentence (`deliverHow`). It marks the routine started when the look delegates and delivered when the expert returned a result and the look ended well; an empty expert or a failed look leaves it for the retry, which is told that whatever already went out is in the chat log. Only a look runs a routine; a chat turn sees the status.
- The brief keeps its headlines in the ordinary page `status/brief.md` (the skill writes it with `Write` and an `expires:` line; whether it ran is `routine_runs`), sends the full brief by the mail provider (`BRIEF_EMAIL=on` for Gmail) plus a short chat message, and counts it delivered only when code saw both: the email send succeed (the provider's `brief.tool`) and something sent (or held) for the chat. A brief that ended without one is failed and owes it (`routine_runs.owes`, `email` or `chat`, shown by `/status` and the doctor), and the retry (at most two starts) is told what already went out and sends only what is owed. Once a day its expert also sweeps the whole inbox, lists archived mail by number and reports what the dream and the looks changed in the notes.
- `/status` and `npm run doctor` list every scheduled item (skill or note) with its schedule, next and last run.

**Reminders** (`src/tasks/remind.ts`, `src/heartbeat/remindtick.ts`).

- Each tick code CLAIMS reminders that came due (an item's `remind_at`, or a snooze that ended; a task with only a due date gets no code ping: the daily brief, or the first look of the morning, says it, per the tasks skill) in the `reminders` table, in one transaction with the item's next state: at most once.
- WAKE WITH A REASON (reminders and meeting prep alike): a claim makes the look due at once, and the look's trigger line carries the event ("Triggered: your task 'X' has its reminder at 10:00", "Triggered: meeting 'Y' with Z starts at 14:00 (in 15 min)") next to the facts. The look decides: usually a short reminder or the prep, nothing if the task is done or called off or this reminder was already said (a brief or list that only named the task does not count). If it posted, the rows are marked `sent` and journaled; if it chose silence they are only marked.
- The one fixed text is the fallback for "no model run is possible", the same for every conversation (an assignee is named): the conversation has no look, or the model is unavailable now (`mayRun` refuses: paused, cooldown, budget, key). There is no timer: with a model that can run, code never says a reminder.
- Quiet hours and `/quiet` hold a reminder unless the item is urgent.

**Meeting prep** (`src/tasks/meetings.ts`, `src/modules/meetings/`, `src/heartbeat/preptick.ts`; `PREP_MINUTES` 15, 0 = off).

- Any run that reads the calendar for the next hours (a look or a chat turn; the tool follows the calendar capability) calls `note_upcoming_meetings`; code validates and stores the meetings.
- Each tick `claimPreps` drops what is too late, skips by rule (`prepSkip`: declined, all-day, private, nobody else) and claims a due row at most once per event id and start, never between 23:00 and 06:00 or during `/quiet`.
- The look decides what helps and, usually, prepares with the `meeting-prep` skill and says it; then `afterPrep` marks the row sent, else it is given back once. Groups have none.

**Records.** Each look is one `look` event: a `wake` audit row and one counted `looks` row (`outcome`: `posted`, `silent`, `failed`, `timeout` or `preempted`). A failed look is retried at the tick period. `npm run heartbeat-report` prints the rows.

Each conversation has its own clock (`src/core/timezone.ts`): a friend's `timeZone` in `tenant.json`, else the owner's, else the Mac's. The Mac's zone is read live from `/etc/localtime` (cached a minute; `TZ` set pins it), so it follows the Mac's "set time zone automatically" when it travels. Where the person is (as opposed to what their clock says) is a normal note, `whereabouts.md`, kept by the model; its index line is the source of truth.

Owner commands run in code before any model (`src/conversation/ownercommands.ts`): `/stop`, `/pause`, `/resume`, `/status`, `/today`, `/quiet`, `/unquiet`, `/tasks`, `/card off`.

## Approvals

Every tool call, in every conversation and run, goes through `src/approvals/permissions.ts`:

1. **Floor** (code): `classify` in `src/policy/policy.ts` with the never-allowed set, the capability set, path containment, module floor data and the vetoes in `autojudge.ts`. It can only restrict.
2. **Judge.** A read or the assistant's own plumbing is free (`isFree`); everything else goes to one model (`JUDGE_MODEL`, pinned to Sonnet 5.6, moved only with `npm run eval:judge`; `approvaljudge.ts`, warm spare in `judgespare.ts`).
   - Its input is code-rendered: the arguments, a PROVENANCE block (`provenanceFor`), the recipients nobody typed with the names reads gave them, and the conversation's own chat log, read live (`recentchat.ts`; an `auto` is judged again on the fresh chat if the person wrote meanwhile).
   - It answers `auto`, `ask` or `fix` (arguments wrong: denied with a hint, at most 2 per tool); a timeout or an error is `ask`. `AUTO_APPROVE=off` skips it.
3. **Question**, chat turns only. A model writes it, naming every recipient and attachment and quoting the text that will go in full, verbatim; code checks that every address, URL, title, subject, time, date and amount appears verbatim (`questionfacts.ts`). The judge (task `check`, `approvalmodel.ts`) then reads the same context as the action judge and the writer (`judgecontext.ts`: provenance, the conversation's own chat read live, the names reads gave to the addresses in the call, the code-rendered details) next to the question, accepts what that context supports (a guest's name, a title or time from a read) and refuses one that does not show the call faithfully (a recipient or attachment missing, the text paraphrased or shortened, a send described as something smaller); a card payment question is checked the same way (it must not hide or soften the charge); only its approval is never judged. A failed check sends nothing and the run is told why ("rewrite it showing every recipient, every attachment and the full text verbatim"), so it asks again. **Questions name the object, not its id:** opaque ids (event, conversation, page, file) are never required and the writer is told never to show them. The name comes from what the assistant created, from any read result of the conversation (`seennames.ts`: id to title and time, for every connector, the same store that names archived mail in the journal) or from the module's lookup (`describe.ts`). A delete of an object still unnamed is sent back to the run once to look it up first (audit `judge-fix`, reason `unnamed-object`), and asked only if it still cannot be named.
4. **Every run may ask** (`RunKind.attended` no longer matters here). A look, its expert, a routine and their browse worker act when the judge says `auto`; when it is unsure the question goes to the conversation's chat through the same ask path as a chat turn, handed off so the run carries on (`handoff.ts`), and held through quiet hours (`approvers.ts` `hold`, `notices.ts submitPost`). A payment needs the card holder's typed YES, as in a chat. Every question lapses after a day, and a yes that comes late runs only if the call is unchanged.

- **Answers.** Only a message that arrives after the question, or a reaction on it, can answer. An exact yes or no for the single open question and 👍 / 👎 are matched by code; any other reply goes to the judge model with all open questions of that conversation (`approvalmodel.ts`, `approvalprompt.ts`). A failed reading approves nothing.
- **Hand-off.** An ordinary ask does not hold the turn: after the question is sent, a `pending_actions` row is stored and the call is denied with "asked, it runs on their yes", so the turn ends and the queue is free. Every kind of yes (phrase, judge reading, reaction, quoted reply, allowed edit) makes one single-use grant for exactly that call and enters a *continuation* turn through the usual intake (`intake.ts continuation`, at the burst, so it merges with waiting messages); `permissions.ts` consumes the grant if the call, the conversation and the rendered details (the mail draft included) are unchanged. A no or silence leaves a fact for the next run, and a yes lasts an hour at most. Payments and browse steps stay on the blocking ask (the same `request`, one question lifecycle: they differ only in that a living run waits on the answer instead of a grant and a continuation). A question that is open keeps no look away and calls none off; a restart brings the rows back (`handoff.ts rehydrate`). `approvals/` cannot import `conversation/`, so `main.ts` hands the continuation in (`wiring.ts`).
- **One approver per conversation** (`approvers.ts`): the question goes to the conversation that triggered the action; an answer from anywhere else, the admin included, never applies. A stranger's registration asks the owner in her own chat (`registerask.ts`).
- **Rules that persist.** A decline is final for the approval window (a day) for the same call (`declined.ts`); a question nobody answered is not a decline (the next run is told it lapsed, and the judge may approve the call later). One rule answers every question, whoever asked it: a quoted reply or a reaction answers it, an unquoted message only if the question is the newest thing Ted sent in that chat (`recentchat.ts latestSaid`), a typed YES to a payment included. An expired question reaches the agent as "not answered in time", with a journal line and no chat message. A send is built from the draft read back from the mail client.

Every ask and answer is audited; `npm run report` lists asks next to their arguments. Full rules: SAFETY.md ("Approvals").

## One event stream: audit, journal, metrics

Everything the assistant does or decides is told once as a typed event (`src/core/events.ts`), and `emit(event)` fans it out to three sinks (`src/core/sinks/`), each a pure projection plus a writer.

- `tool`, `dream`, `notice`, `payment`, `removal`, `task`, `expired` and `record` events become audit rows (and, where useful, journal lines); `done` (a non-read call succeeded) is a journal line; `look` is a `wake` audit row plus a `looks` row.

- **Audit** (`logs/audit.jsonl`): `{ ts, source, tool, decision, meta? }`, arguments clipped, secrets redacted. A friend's rows have every word-bearing field replaced by its length: the admin never reads what a friend said.
- **Journal**: one readable line per action (never a read), in the log of the conversation it happened in: `What. Why: ... Undo: ...`. The what is code-rendered (`src/approvals/journalrender.ts`); the why comes from code first. It is written when the call SUCCEEDS (`noteDone`; `test/journalconsistency.test.ts`).
- **Readers.** The `journal` tool (`src/modules/memory/journaltool.ts`) answers "what did you do today" and "why did you archive X" and returns the archived mail with each id, so Ted can bring one back when asked; `/today` is the code-only summary; a look sees the newest twelve lines as `(you did: ...)`. Journal lines survive log compaction for 90.

## Memory

Working memory is the conversation's resumed session. Episodic memory is `logs/audit.jsonl`, the conversation log and the `looks` table. Procedural memory is the bundled skills in `plugin/skills/` (no personal details). Semantic memory is the notes. Mail has one provider-neutral skill (`mail`: triage, drafting, guardrails) and one thin skill per provider (`mailbird`, `gmail`: tool names and quirks); a mail module brings both, so only the provider in use is offered.

- **Notes are pages** in `conversations/<convId>/notes/`: markdown the model names and organises itself, a page per subject (a person, a project, a trip), related pages linked with `[[page-name]]`, one folder level allowed (`people/mara-silva.md`), plus `MEMORY.md`, kept by the SDK's auto-memory. What a page is for is the model's: facts, preferences and standing instructions alike. Code imposes three folders and two fixed names. A page's **class** is its first folder (`classOf`, `src/memory/notes.ts`, case-insensitive): `routines/` (front matter `when:`, planned by `src/tasks/routines.ts`, see Routines; the dream never changes them), `setup/` (calendars, Notion pages, how the owner writes: written by the skills, never a dream target or source), `status/` (the assistant's own records, each with `expires:`; not in the index, not snapshotted, ignored by the dream); everything else is a page. `style.md` (one rule a line) is what groups and the participation gate are shown of the owner's tone; `hard-names.md` is the transcriber's list. A page may carry `expires:`, `description:` (its index line), `title:` and `person: Full Name` (the people module reads those; fields may sit nested under `metadata:`, where the SDK's writer puts them). One listing, `walkNotes`, serves reading, search, caps, snapshot, undo and retention (`.md` only, symlinks not followed, one folder deep).
- Containment (`isInside`, `src/core/contain.ts`) is the only write gate. Every note written, edited or forgotten is mentioned in the reply and audited. **A note grants nothing**: it can steer judgement (what to archive, how to write) but every action is still judged by the code floor and the judge, and the section 5 invariants hold whatever a page says. Notes may come from any source and any run, a background look included; the persona tells the model to lean strongly on the person's own words, to be careful with mail and web content, to trust a mail clearly from the owner or from a known contact more than one from an unknown sender, to say in the page where it came from, and to save no standing instruction when in doubt. A look's write is a journal line like any action (the daily brief reports what the looks changed); "forget that" (`forget_note`) is the undo.
- **One memory for every run.** A chat turn and a look, of the owner, a group or a friend, are built the same way (`runFor`): the SDK's auto-memory (`autoMemoryDirectory` is the conversation's notes folder), the SDK's `Read`, `Write` and `Edit` confined to that folder by `classify` (`isInside`), and one memory server. There is no second set of note tools for unattended runs and no mark on what they write. `MEMORY.md` is **code's**: `writeIndex` (`src/memory/notes.ts`) regenerates it from the pages' front matter after a `Write` or `Edit` in the notes folder (the PostToolUse hook in `agentrun.ts`, which replaces whatever the model or the SDK wrote there), after `forget_note`, the dream's apply and undo, a saved feedback note, and at the start of every run (`runFor`, for what expired or was edited meanwhile). Its format: a heading, then up to three parts, `## routines`, `## setup`, `## pages`, one line each (`- [Mara Silva](people/mara-silva.md) - description (until DATE)`); pages in path order, so an edit changes only its own line; `status/` and expired pages left out. It has a **guard** (`INDEX_MAX_CHARS`, 64 000 characters, a runaway guard: every page has its line): over it the folder with the most text collapses to one line of its page names (`- trips/ (14): essen-qbr, lisbon, ...`), again and again until it fits, and only then is the tail left out, ending with `(+N more pages: search_logs finds them)`; routines and setup always show in full. The SDK's own auto-memory prompt tells the model to maintain `MEMORY.md`; the persona tells it not to, and code's version wins either way. The hook's `Read` of a page feeds the journal's "per your notes: ..." for every run. Policy refuses a write over `MAX_NOTE_CHARS` and a new page beyond `MEMORY_MAX_NOTES`. The expert a look delegates to is handed the index as fenced data (`readIndex`).
- **Tools and search** (`src/modules/memory/memory-tools.ts`, one server for every run): `forget_note`, `search_logs`, `journal`, `undo_dream`. Search (`src/memory/search*.ts`) uses a rebuildable SQLite FTS5 index per conversation (a page is named by its path and found by the targets of its `[[links]]` too), scored with BM25 in TypeScript (`Ranker.score` is the seam for another ranker).
- **Migration (temporary).** The first start after the move to pages runs `migrateAll()` (`src/memory/migrate.ts`, called in `main.ts` before anything else runs on the notes) for every conversation folder: it keeps a copy of the whole old notes folder in `notes-premigration/` beside it, moves each flat file by its old prefix (setup and voice files to `setup/`, status files to `status/`, routine files to `routines/` with the `routine_runs` key renamed, style files into one `style.md`, people files to a page with `person:`, the others to plain pages; a name that is taken gets `-2`), puts the old dream snapshots (`notes-backup/`) inside the copy (`dream-snapshots/`) so "undo the dream" only ever sees snapshots of the new layout, repairs what the move left (once per conversation, marker `.layout` content 3, the pages copied to `notes-prerepair/` first unless the move just copied them): a `[[link]]` to a missing page is rewritten to the page the move made from it when exactly one exists, a `person:` the move invented from a file name is removed when that name is not in the page, a legacy-prefixed `name:` line is dropped (nothing reads `name:`); then makes the index again and writes the marker `notes/.layout` last, so an interrupted run starts the conversation again. A conversation that fails stops the start (the old files stay put); the log and the audit say ids and counts only, never a file name. The nightly dream then merges the many small pages into subject pages. `scripts/restore-premigration.ts <conversation id>` puts one conversation back (with the release reverted). The cleanup release deletes all of it.

**The dream** (`src/conversation/dream.ts`, `createDreamer`). Once a day, on the first tick at or after the preset's `rhythm.dream.hour` (4), for every conversation whose set has `dream` and whose person said enough since the last dream (preset `rhythm.dream`), a tool-less model sees the pages and what the person said and answers with JSON. Its purpose is to keep the memory a small, current wiki: merge duplicates into the page that covers the subject, split a page that has grown past about 4000 characters, link related pages, and check pages about plans and dates against what was said. Code decides (`planOps`, `src/memory/dreamplan.ts`):

- what a page says is the model's judgement; the code keeps data integrity and provenance honest: `evidence`, when given, must be a verbatim quote of the person's own words (a made-up one rejects the write; a write with none is a tidy and is logged as one); a merge may only be shorter than its sources and then takes them away; a delete needs an expired date, their words or a reason (at most 3 on a reason alone);
- only pages (class `page`) are targets: `routines/`, `setup/` and `status/` are never the dream's, `setup/` and `status/` are no source of a write either (they may hold mail text; a dropped source is named in the log), a routine may be a source, read-only; `style.md` and `hard-names.md` are never merged away; at most 20 writes and 12 deletes;
- pages are snapshotted first (7 kept; the copy skips `status/`) and `undo_dream` restores them, folders included; a page changed while the model ran is skipped. A friend's dream logs ids and counts only, never a path.

**What the notes learned on their own** is not handed to any run. A look's note writes are journal lines like any action, and the dream's run is a journal line with its change count (its snapshot is what `undo_dream` restores); "what did you learn" is answered from the `journal` tool.

**Corrections** (no code path of their own). A 👎 on something Ted did or sent, an undo, or "don't do that" is learned by the run itself under the general learning rule in the persona (`shared.md`): it works out the rule and saves a note. A reaction turn is given the reacted message (fenced as data) and the journal lines around it with their "why" (`journalAround`). The model writes the note; no code checks it (notes grant nothing; every action is still judged).

Safety rules and operational settings (quiet hours, limits, model, names) are never memory.

## Tasks

Each conversation has its own task list in its own `assistant.db` (`src/tasks/`, `src/modules/tasks/`, capability `tasks`): tasks, promises (`i_owe`) and things waited on (`owed_to_me`). It is the person's data: no retention, nothing deleted.

- **Data.** `items` (kind, title, local `due` with zone, `remind_at`, `snooze_until`, `repeat`, person, assignee, status `open|done|dropped|snoozed`, origin `owner|member|friend` (whose conversation made the row; old rows may say `inferred`, which nothing reads), source kind and ref) and the append-only `task_events`. `dropped` is the end state; triggers refuse a DELETE on `items` and any change to `task_events`.
- **Store** (`src/tasks/store.ts`). Every mutation is one transaction plus a `task` event; validation is strict and duplicates are not added. Every run is told what was closed in the last 7 days (`tasksFacts`), so an older source does not bring it back. At most 1000 open items and 10 added a day by looks (`LIMITS`; counted from the history's `by`, "assistant (look)"). The model resolves "next friday" into an ISO date; code validates (`repeat.ts`, `when.ts`). `tags` are the one open-ended field (a JSON column, `normaliseTags`: lower case, `#` dropped, spaces to a hyphen, no duplicates, at most 8 of 30 characters); kind, person and source stay typed fields that code depends on. `list_tasks` shows and the look facts carry one line of the tags in use with counts (`tagsLine`) so a run reuses `work` rather than inventing `job`; `list_tasks` takes `tags` (items having all of them).
- **Tools** (`mcp__tasks__`): `add_task`, `update_task`, `complete_task`, `drop_task`, `snooze_task`, `list_tasks`, and `task_page` (posts the link of the list's web page, or replaces it with `renew`). (The one-time Notion import is gone: the owner's tasks were brought over, those items keep `source_kind = 'import'`; a new request to bring tasks from Notion is the model reading Notion and calling `add_task`.)
- **Who may change what.** The person and any group member. A look has the same task tools as a chat turn: it adds tasks from mail, completes, edits, snoozes and drops when the chat or a mail clearly shows it, and tells the person. Its changes are attributed to "assistant (look)" in `task_events.by`; reopen undoes any of them.
- Reminders are under "The heartbeat look". `/tasks` lists open items by section, in a group too (the intake's command step; the group has the `tasks` capability).

## Tool modules and the manifest

A tool is a module: a plain `ToolModule` (`src/modules/types.ts`) in `src/modules/<name>.ts` or `src/modules/<name>/module.ts`. It declares its connection (SDK built-ins, a claude.ai connector, an in-process server or a separate process), manifest rows, `free` calls, `never` flags, floor data that can only restrict, skills and setup questions.

- `src/modules/index.ts` lists them; `loaded()` is every module without a slot plus the one `MAIL_PROVIDER` names (`mailbird`, `gmail` or `none`).
- `src/modules/runtime.ts` binds each module to the code it wraps, so declarations import nothing of the application. To add a tool: write the module, list it, bind a server in `RUNTIME` if needed, add its skill (`test/modules.test.ts`, `test/manifestrows.test.ts`).
- `src/policy/toolmanifest.ts` is the one table of tools the model might get. A row names the tool, provider, generic action (`read`, `draft`, `send`, `archive`...), the gating capability (`cap`) and optionally `attended` (only where someone waits, or only in unattended runs) and `who` (only for a friend's own connection, the browse worker's browser, the owner's own records). `isFree` says whether a tool runs without the judge; an unlisted tool asks unless its name is a read verb.
- Whatever has the action `send` is judged the same way for any provider; `mailView` normalises an outgoing mail so approval text and judge input are identical.
- `hiddenTools`, `HIDDEN_CONNECTORS` and `<MODULE>_TOOLS` (`NOTION_TOOLS`, `MAILBIRD_TOOLS`, `GMAIL_TOOLS`, `DRIVE_TOOLS`, `DOCS_TOOLS`) only decide what the model sees, not what needs approval.

**Skills** are an SDK plugin in `plugin/`, offered with the `skills` option so nothing from `~/.claude/skills` leaks in. `skillsFor(capabilities, owner)` is the list: the owner's is the whole plugin (`ownerSkills()`); a group's or friend's is the shared skills her capabilities allow. The shared ones are `web-research` (every conversation with web search: how to search, verify and date a find), `how-ted-works` (every conversation: explains Ted from its public code), `research-booking`, `surf-conditions`, `draw` and `cards`.

- A skill's frontmatter may say `delegate: sonnet|opus` and `tools: [...]`.
- The `setup` skill saves calendars, tasks and writing style as pages in `setup/` (`missingSetup`).

## Browse and payments

`browse(task)` (`src/modules/browse/browse.ts`) is an in-process tool for the owner's chat, every background run, friends and groups. It starts a separate run with the `browse` profile: a fresh session, no skills or notes, `WebSearch` and one MCP server, the pinned `@playwright/mcp` browser (`npm run setup:browse`).

- **Code decides:** addresses (plain http(s), public DNS answer; every connection passes the egress proxy `browseproxy.ts`), the caps (fixed in `settings.ts`) and that payment and login fields always ask the owner.
- **The judge decides** commit-like steps (`classifyClick`): `auto` for read-only steps, `ask` for anything that books, buys, sends or submits personal details. An approved plan carries forward on the same site for 10 minutes (`BrowseGuard.offer`).
- **Saved details** (`profile.ts`, `npm run profile`): the owner's non-secret details in OpenBao; the worker types `{{profile:KEY}}` and only the guard turns it into a value, bound to the site's registered domain.
- **Card** (`card.ts`, `cardcli.ts`, `paymentrules.ts`, `payments.ts`, `browsecard.ts`; `npm run card`): one OpenBao item, the owner's only. The first card detail asks for a typed YES in the owner's own chat (a look's included); the card is decrypted only after it. Never judged, never for a group or friend. The kill switch is a file (`/card off`).

Screenshots are kept per turn and delivered only through `send`. Files (a mail attachment, a saved page, a workbench output, a document or picture the person sent) belong to the conversation: `adoptFile` stores each once under `conversations/<convId>/files/file<N>/`, the id stays valid across turns and restarts, the run's status lists the newest few, a mail draft's `attachments: ["file1"]` becomes the stored path after the checks, and the `held-files` retention rule sweeps them after 30 days. A conversation reads only its own folder. Details: SAFETY.md ("Browsing", "Payments").

## Secrets, OpenBao and the intake page

Secrets never go through the chat or a model. They are entered at the local CLI (`npm run card`, `npm run profile`) or on the intake page, and the audit keeps lengths only.

- **OpenBao** (`src/secrets/openbao.ts`, `secrets.ts`, `keychain.ts`): a small client over `fetch`, loopback only, pinned certificate. `TenantSecrets(bao, tenant)` reaches only `tenants/<tenant>/<kind>/<name>`; `card` is owner only. Callers fail closed. `npm run openbao` installs and runs it.
- **The web pages of a conversation** (the cards page, the task page and a friend's connections page) share everything but their content. `src/conversation/linkedpage.ts` is their server: the secret link `INTAKE_BASE_URL/<page>/<token>` (`src/core/pagelinks.ts`), whom it opens for (a suspended friend's, and a group's nobody sponsors, is the same 404 as a dead link), the PIN (`pin`: on for tasks and connections, off for cards), the headers and CSP, the rate limits, and what a POST must bring (the page's own Origin, a content type, a small body, and with a PIN the cookie and a CSRF token). `src/core/pageapp.ts` is the browser's side: the manifest and icons (each link is an app of its own), the service worker (`pageworker.js`: network first, the kept copy when Ted is away or takes over 4 seconds, deleted on a 401 or 404), the outbox (`pageoutbox.js`: what a person does waits in `localStorage` with its moment, goes oldest first and leaves only when the server has it; retried when the page is shown, online, and every 30 seconds; an entry that can still be undone is held for some seconds, and if the page is left meanwhile a beacon takes it, unless something older still waits) and the PIN and dead-link page, which also removes what the page kept, except what waits to be sent. The answers mean the same on every page: 404 the link is dead, 401 the PIN is due, 410 (400, 409, 413) this can never be done, anything else try again later. An entry carries the moment it was made, by which the server knows one that is sent twice; a device's clock over a minute ahead is not believed, but the same entry gets the same moment again (`moment`). A page adds its `get`, its `post` and its look.
- **The task page** (`src/tasks/taskspage.ts`, served by `src/modules/tasks/pageserver.ts`): every conversation's list (the owner's, a friend's, a group's) under its own secret link, `INTAKE_BASE_URL/tasks/<token>`, started by the agent on `127.0.0.1:TASKS_PAGE_PORT` and published by the tunnel at `/tasks`, like the cards page. The link (`src/core/pagelinks.ts`) shows nothing by itself: the first visit chooses a PIN (`page_link.pin`, salted scrypt), each device enters it and gets a cookie signed with the link's own key for 30 days, 10 wrong PINs in a row end the link (counted in the database before each check), and `task_page` with `renew` replaces link, PIN and key together, which locks every device out. Under the link: GET plus three POSTs per open task (tick it off, move its date a day earlier or later, or pin it to or unpin it from focus today with an explicit `on=1|0`, all through the store; a CSRF token and the page's own Origin are required), rendered by code. The look of the page, its PIN form and `/done` is the design system they share with the learning cards page (`src/core/ui.ts` and `ui.css`) plus `taskspage.css`. The page's script puts every action (also a rename and an add) in the outbox and paints it at once, so actions work while the agent is away: the store runs them at that moment, and `hasEvent` (the history) stops one sent twice. A tick waits six seconds in that queue before it is sent, so the page's "Undo" only takes it out again. A pill bar at the top filters the rows client-side: the free tags and the typed fields the row shows (kind, person, from mail or meeting, reminder, repeats, urgent), with counts; a row carries its pills in `data-pills`, a row shows when it has every selected pill (AND), `all` clears, the selection is kept in `localStorage`. Every link also serves `/done` (`src/conversation/donepage.ts`): the conversation's own journal by day with an undo button where code can reverse an entry (archived mail only with the `login` capability: the restore acts on the owner's mailbox) (`POST .../done/<ts>/undo` with the same checks; the entry is found again in the journal and judged by today's state), each undo a journal line.
- **The intake page** (`src/intake/intakeserver.ts`; `npm run intake`): a separate process on `127.0.0.1:INTAKE_PORT` behind a tunnel (`INTAKE_BASE_URL`). A friend's run has `get_setup_link` and `setup_status`.
- **The connections page** (`src/modules/intake/pageserver.ts`): what a friend can connect and whether it is, on the shared page server (`linkedpage.ts`) under its own permanent link `INTAKE_BASE_URL/connect/<token>` and PIN, started by the agent on `127.0.0.1:CONNECT_PAGE_PORT`. `get_setup_link` returns this link. It takes no secret: a button makes a one-time link and goes to the intake page, so a secret or a sign-in still needs a fresh single-use link, and the process that writes it still has only the write-only token.
- A link is 128 random bits kept as a hash in `instance/intake/`, bound to one person and one purpose, single use (an atomic rename), expiring after 15 minutes. Purposes (`PURPOSES`): `profile`, `card`, `google`, `notion`.
- The page writes through a write-only token, records only names and lengths and never writes the owner's folder.
- **OAuth** (`src/intake/oauth.ts`): PKCE, a single-use `state` bound to the link, and the callback route, written once; Google and Notion are `OAuthProvider`s.

## Tenancy: friends and groups

One instance, one messenger account, several people. Always on. A friend is a `tenant(id)` conversation (`friend-<id>`): the owner's pipeline with the group's isolation (policy source `group`).

- **Routing** (`src/tenants/tenantroute.ts`): identity is the sender's account id. A tenant's message goes to her conversation; a suspended tenant's to nobody.
- Anyone else is a registration request (`registration.ts`): one fixed reply with no model call, her messages held and read by no model, and a question to the owner in her own chat. Limits: one open request per sender, 10 open, 3 new an hour, 7-day expiry.
- **Registry** (`src/tenants/tenants.ts`): `instance/tenants.json`, one record per person, never a key. Owner-chat tools: `list_tenants`, `invite_person`, `suspend_tenant`, `resume_tenant`, `remove_tenant`; `npm run tenants` is the terminal side (the admin role moves only through `set-admin`).
- **Her run** (`src/conversation/tenantrun.ts`, then `runConversation`): gates without a model first (`mayRun`), then the same run path on the instance key, her spend rows and her cooldown. A refusal of the key pauses every friend and hands the owner a fact for her next run (`keynotice.ts`, `core/notify.ts`).
- She has no owner connectors, payment, saved details or Drive. Her look needs `heartbeat` and `wake`, her dream `dream`; her approvals go to her chat and her audit rows carry no words.
- **Groups** have the same shape with a fixed capability set, no connectors, shared skills only and the gate for untagged messages.
- **Google for friends.** With a Google OAuth client set, a friend connects her own Gmail and Calendar through the `google` purpose (PKCE, offline access; the refresh token goes to `tenants/<id>/google/oauth` through the write-only token).
  - One pinned MCP server process per friend (`GOOGLE_MCP_COMMAND`, `src/modules/google/googlemcp.ts`) is closed after the heartbeat interval plus 5 minutes (at least 20) unused.
  - The run never sees it: an in-process credentialed proxy (`src/intake/mcpproxy.ts`) lists only the tools her set offers and pins her address. A revoked grant is marked (`markNeedsReconnect`) and she gets a new link.
- **Notion for friends.** The hosted MCP server (`NOTION_MCP_URL`) through the same proxy and OAuth helper, with one public client for the instance (`instance/notion-client.json`). Refresh tokens rotate: `NotionTokens` refreshes under a per-friend lock and stores the new token before using the access token.

## Speed and cost

Every model call re-sends the whole context, so the levers are what the model sees and keeping the prompt cache warm.

- **The model sees only the tools it uses:** unused connectors are hidden (`HIDDEN_CONNECTORS`), Notion, Google Drive and Google Docs are cut to the tools the skills use (`NOTION_TOOLS`, `DRIVE_TOOLS`, `DOCS_TOOLS`; Drive create/update/copy/share/download and Docs update were ~7k tokens a call), tools policy always denies are hidden (`hiddenTools`). Keep these in step with the skills.
- **Warm processes** (`src/core/warmslot.ts`, `src/run/agentwarm.ts`; `WARM=on|off`, 60 minutes idle) for the owner's chat, the most recently active groups (`GROUP_WARM_SLOTS` 2) and friends (`TENANT_WARM_MAX` 2), plus one Haiku spare each for the group gate and the judge.
- A process is reused only if what it was built from is unchanged, and never for another conversation.
- **Connectors are waited for at start-up** (`MCP_CONNECTION_NONBLOCKING=false`), or the first call runs without its tools and the cache is lost. A connector that still failed or is pending when the message is due is waited for or reconnected for a few seconds first (`src/run/connectorwait.ts`); each run's init logs every server's status and a "No such tool available" result logs the tool's name. The prompt cache lives an hour; per-turn changes go in the turn's message, not the system prompt (`src/run/turncontext.ts`).
- Every answered turn logs one `timing` line of durations (`src/core/timing.ts`). The run gate and lease are under "The run model".

**Retention.** `src/core/retention.ts` is a registry of rules plus a tick job that runs the due ones once a day from 03:30; file rules are in `src/heartbeat/retentionrules.ts`, stores register their own. `RETENTION=off` stops it; `npm run retention -- --dry-run|--now`. The `conv-db` rule trims every conversation's `assistant.db` (seen mail, held posts, voice notes, old meetings) and removes state keyed by something that can disappear: a `routine_runs` row whose `routines/<name>.md` page is gone (a broken note still counts as there; a run in progress stays until it is stale), and a `claimed`/`retry` reminder mark older than a day whose task is done, dropped or gone (an open task keeps its marks). Audit, task history and the payments ledger are never pruned this way.

**Text length tiers.** `LIMITS` in `src/core/sanitize.ts` names one constant per purpose (a control name, a subject, a log line, a message, a mail body, a page view, a text file). One tool result is capped by 60,000; `capTotal` in `src/core/toolclean.ts`.

## Project layout

Folders depend downward only (`test/boundaries.test.ts`): `heartbeat/` on `conversation/` on `run/` on `modules/` on `approvals/` on `policy/` on `tenants/`, `intake/` and `memory/` on `cards/`, `tasks/` and `secrets/` on `core/` (`cards/` also reads `tasks/when.ts`).
Outside `src/`: `packages/` (`messenger`, `signal`, `speech`), `plugin/skills/`, `assistants/ted/` (the preset), `scripts/` (CLIs, installers), `launchd/`, `assets/`, `test/`.
`test/docs-layout.test.ts` wants a line below for every file under `src/`.

### src/

Entry points.

```
src/cli.ts  report / restore / doctor
src/doctor.ts  `npm run doctor`
src/main.ts  composition: messenger in, pipeline, tick jobs, wiring
```

### src/heartbeat/

The tick and the look of every conversation.

```
src/heartbeat/convretention.ts  retention rule for every assistant.db
src/heartbeat/dbretention.ts  retention rules for instance.db
src/heartbeat/heartbeat.ts  the free tick, sleep detection, liveness
src/heartbeat/look.ts  a conversation's heartbeat run
src/heartbeat/facts.ts  the facts a look and a chat turn are handed, delivered once (factsFor)
src/heartbeat/notices.ts  held posts, quiet hours, the cap, owner notices
src/heartbeat/preptick.ts  claims meetings for prep: skip and night rules
src/heartbeat/remindtick.ts  claims due reminders; the fallback line
src/heartbeat/report.ts  `npm run heartbeat-report`
src/heartbeat/retentionrules.ts  retention rules over files
src/heartbeat/updates.ts  product updates (`updates/*.md`): which one a chat hears of next, told once
src/heartbeat/wake.ts  the `wake` job: reminders, claims, compaction, looks
src/heartbeat/wiring.ts  AppContext and wire(): module-level hooks
```

### src/conversation/

The pipeline of every conversation, the dream, a friend's turn.

```
src/conversation/conversation.ts  createPipeline: the one pipeline
src/conversation/conversationmodel.ts  Conversation (owner, group, tenant) and pipeline types
src/conversation/delivery.ts  reply delivery: text, voice, picture, typing
src/conversation/document.ts  files people send, made ready for the model
src/conversation/dream.ts  the nightly dream: one dreamer for all
src/conversation/edit.ts  edited and deleted messages (pure parts)
src/conversation/forget.ts  `npm run forget`: a friend or a group
src/conversation/gate.ts  participation gate for untagged group messages
src/conversation/group.ts  a group's way of answering (sticky address, the gate, its prompt), ownership check
src/conversation/groupstore.ts  a group's folder and history
src/conversation/guards.ts  owner check on the sender (pure)
src/conversation/intake.ts  the one intake: the chain of steps, the table of differences, replay
src/conversation/lang.ts  the voice reply's language check
src/conversation/ledger.ts  wake/action ledger in the log: when a look is due
src/conversation/markdown.ts  Markdown to Signal text styles
src/conversation/messenger.ts  the app's meeting point with the chat platform
src/conversation/openbytes.ts  bytes the assistant fetched (a mail attachment) made ready for the model
src/conversation/outbound.ts  sending, echo guard, retry of a failed send, one message per paragraph
src/conversation/ownercommands.ts  /stop /pause /resume /status /today /quiet /tasks
src/conversation/queue.ts  bursts, one turn at a time per conversation
src/conversation/quiet.ts  a conversation's `/quiet` switch
src/conversation/quote.ts  quoted text in, threaded answers out
src/conversation/replay.ts  finds what a restart, a lifted limit or an early-ended turn lost, in every conversation
src/conversation/summarize.ts  the small model that summarises old log lines
src/conversation/tenantremoval.ts  removeFriend with her voice-note index
src/conversation/tenantrun.ts  a friend's turn: gates that need no model
src/conversation/split.ts  a reply split at its blank lines: lead-in, list and the [[whole]] copy marker kept together
src/conversation/voicereply.ts  the [[voice]] marker and voice option
```

### src/run/

What a model run is made of.

```
src/run/agent.ts  runConversation, runLook, prepare: one runTurn for every trigger
src/run/agentrun.ts  RunOptions, buildOptions, runAgent, the stream
src/run/agentwarm.ts  the keyed pool of warm processes
src/run/interrupt.ts  a running chat turn that a newer message cuts at its next tool call
src/run/connectorwait.ts  holds the owner's first message until every connector is connected (pending waited for, failed reconnected)
src/run/ceiling.ts  wall-clock ceiling of a run, `/stop`
src/run/chatsession.ts  session resume and in-place compaction
src/run/turncost.ts  what one query cost: the delta when plausible, else its own usage priced, always within the run's cap
src/run/chattail.ts  the conversation log as a run reads it: the tail, the lines a session has not seen
src/run/delegation.ts  experts and the hooks that enforce delegation
src/run/image.ts  pictures people send, checked and shrunk
src/run/persona.ts  system prompts from the preset's templates
src/run/rules.ts  the look's answer schema, clamp and parser
src/run/runoptions.ts  runFor and the message/look table: one builder for every run
src/run/scope.ts  what a look is made of; "anything to look at?"
src/run/session.ts  when a session resumes, restarts or compacts
src/run/sessionstore.ts  the `session` row of assistant.db
src/run/turncontext.ts  what a session is told at the start of a turn
src/run/updated.ts      the "Ted was updated" fact: merge subjects since a conversation's last run
```

### src/modules/ (and one folder per feature)

`module.ts` is the light declaration; the other files are the code it wraps.

```
src/modules/archivecap.ts  archive cap per run; which calls archive or restore
src/modules/builtin.ts  built-in tools: web search, fetch, notes files
src/modules/calendar.ts  the guests floor of every calendar; Google Calendar connector (without Mailbird)
src/modules/connectors.ts  which connectors the last run saw (doctor only)
src/modules/drive.ts  Drive, Docs and Claude Docs connectors
src/modules/ibkr.ts  Interactive Brokers: never allowed
src/modules/index.ts  the list of modules; which are loaded
src/modules/intake/module.ts  rows of a friend's setup tools
src/modules/intake/pageserver.ts  the connections page (/connect/<token>): what a friend can connect, and a button that makes a one-time link; served by conversation/linkedpage.ts
src/modules/notion.ts  Notion through the owner's connector
src/modules/runtime.ts  the code each module wraps, bound by name
src/modules/skills.ts  which skills a conversation may load
src/modules/tenants.ts  the owner's tenant administration tools
src/modules/types.ts  the shape of a tool module
src/modules/browse/browse.ts  the browse sub-task: prompt, schema, entry tool
src/modules/browse/browsecard.ts  one payment's state and the owner's question
src/modules/browse/browsecdp.ts  point-click lookup
src/modules/browse/browseguard.ts  BrowseGuard: decides every browser call
src/modules/browse/browseproxy.ts  egress proxy checking every host
src/modules/browse/browserules.ts  pure rules: addresses, commits, payment fields
src/modules/browse/browseserver.ts  is browsing set up; the server command line
src/modules/browse/browsevision.ts  pure rules of the worker's vision (screenshots, point clicks)
src/modules/browse/card.ts  card item in OpenBao, kill switch, CardAccess
src/modules/browse/cardcli.ts  `npm run card`
src/modules/browse/module.ts  browse: the entry tool and browser server
src/modules/browse/paymentrules.ts  pure rules of a card payment
src/modules/browse/payments.ts  the payment ledger
src/modules/browse/profile.ts  the owner's saved details in OpenBao
src/modules/browse/profilecli.ts  `npm run profile`
src/modules/files/filetool.ts  the open_file tool: a PDF, text file or picture from a web address or a mail attachment, kept for the turn (and for send); a long PDF is searched and read by page range
src/modules/files/webfile.ts  the https fetch for open_file: the browse worker's address rules, every redirect re-checked, 20 MB
src/conversation/pdfdoc.ts  a PDF's facts, outline, local text search and page cut-out (pdfjs-dist, pdf-lib)
src/modules/files/module.ts  files
src/modules/cards/cardspage.ts  the practice page (/learn/<token>, state, review), page.html beside it; served by conversation/linkedpage.ts
src/modules/cards/cardtools.ts  the `cards` tool: list, add, edit, due, review, link
src/modules/cards/module.ts  cards
src/modules/draw/drawtool.ts  the draw tool: SVG in, PNG out
src/modules/draw/module.ts  draw
src/modules/draw/svgclean.ts  rebuilds model SVG from an allowlist
src/modules/draw/svgrender.ts  SVG to PNG with resvg
src/modules/gmail/gmail.ts  relay for the few calls code needs
src/modules/gmail/gmailrules.ts  Gmail floor rules a flag cannot say
src/modules/gmail/module.ts  Gmail connector (MAIL_PROVIDER=gmail)
src/modules/google/googlemcp.ts  the pinned MCP server, one process per friend
src/modules/google/module.ts  a friend's own Gmail and Calendar tools
src/modules/mailbird/accounts.ts  the person's own mail addresses (list_accounts, cached) for the recipient floor
src/modules/mailbird/attachments.ts  an attachment from get_attachment_content, as bytes
src/modules/mailbird/calendar.ts  Mailbird's calendar (the calendar of MAIL_PROVIDER=mailbird)
src/modules/mailbird/mailbird.ts  MCP client for the local mail server
src/modules/mailbird/module.ts  Mailbird (MAIL_PROVIDER=mailbird)
src/modules/mailbird/proposals.ts  a draft read back; the send-approval text
src/modules/meetings/meetingtools.ts  `note_upcoming_meetings`: validates and records
src/modules/meetings/module.ts  manifest row of `note_upcoming_meetings`
src/modules/memory/dreamscope.ts  where a conversation is dreamt
src/modules/memory/journaltool.ts  `journal`: what was done and why
src/modules/memory/memory-tools.ts  `forget_note`, `search_logs`, `journal`, `undo_dream`
src/modules/memory/module.ts  the memory module
src/modules/notion/module.ts  a friend's own Notion tools
src/modules/notion/notionmcp.ts  the hosted Notion MCP connection
src/modules/people/module.ts  `find_person` declaration
src/modules/people/people.ts  notes and contacts as candidates, ranking
src/modules/people/peopletool.ts  the `find_person` tool
src/modules/send/connectorback.ts  a connector that came back pulls the owner's next look forward
src/modules/send/module.ts  send
src/modules/send/send.ts  the send tool: speak mid-turn
src/modules/send/shots.ts  the conversation's held files (screenshots a browse run listed and drawings included) (files/ in its folder), delivered via send
src/modules/shell/box.ts  the workbench box: one throwaway Apple `container` VM, no network, bytes in and out
src/modules/shell/module.ts  shell
src/modules/shell/shelltool.ts  the run tool of the workbench: files in, command, files out
src/modules/tasks/module.ts  task tool rows
src/modules/tasks/routinelist.ts  the routine notes of a conversation; the reply to a routine note write
src/modules/tasks/taskfacts.ts  code facts about the list for the judge and chat
src/modules/tasks/tasktools.ts  the task tools, and task_page (the link of the list's web page)
src/modules/tasks/pageserver.ts  the task page (/tasks/<token>): its actions and the page of what was done; served by conversation/linkedpage.ts
src/modules/voice/module.ts  voice
src/modules/voice/voicenote.ts  voice notes received in each conversation
src/modules/voice/voicetool.ts  the voice tool: a conversation's cloned voice
src/modules/weather/kitespots.ts  seed list of kite spots
src/modules/weather/module.ts  weather
src/modules/weather/shore.ts  onshore or offshore wind at a launch point
src/modules/weather/weather.ts  weather tool bodies
src/modules/weather/weathertools.ts  read-only weather tools
```

### src/approvals/

How a tool call becomes an answer.

```
src/approvals/approvalask.ts  asking: the question and the audit
src/approvals/approvaljudge.ts  the one judge model: prompt, schema, spare
src/approvals/approvalmodel.ts  model calls (answer, write), fail closed
src/approvals/approvalprompt.ts  prompts and strict parsers
src/approvals/approvalreport.ts  `npm run report`
src/approvals/judgecontext.ts  the one context of the judge's tasks: provenance, the chat log, seen names, details
src/approvals/approvals.ts  open approvals: fast yes/no, judge, reactions
src/approvals/approvers.ts  the approver of each conversation
src/approvals/handoff.ts  a question that does not hold its turn: grant, continuation, restart
src/approvals/pendingstore.ts  the stored question and single-use grant (pending_actions)
src/approvals/auditargs.ts  a call's arguments for the audit, capped
src/approvals/autojudge.ts  the judge's input and the vetoes before it
src/approvals/created.ts  what the assistant itself made (24 hours), to name it in a question or the journal
src/approvals/declined.ts  declines stay final for the approval window
src/approvals/describe.ts  names an object known only by id
src/approvals/seennames.ts  id to title (and time), address to name, from the run's own read results
src/approvals/format.ts  readable approval text per tool call
src/approvals/journalrender.ts  journal lines by code: what, why, undo
src/approvals/judgespare.ts  the judge's warm spare
src/approvals/permissions.ts  the permission callback: floor, judge, question
src/approvals/questionfacts.ts  verbatim check of a question
src/approvals/recentchat.ts  the conversation's own chat, read live for the judge, the writer and the check
src/approvals/registerask.ts  asks the owner whether a stranger may join
src/approvals/turnscope.ts  which message started a turn, for provenance
```

### src/policy/

What a call may do, from data only.

```
src/policy/capabilities.ts  capability set, tools and skills of a conversation
src/policy/identity.ts  what only a conversation's kind says: own, group
src/policy/guests.ts  does a call name people?
src/policy/mailview.ts  the one view of an outgoing mail
src/policy/neverallowed.ts  the never-allowed set (pure)
src/policy/policy.ts  allow / ask / deny from manifest and hard rules
src/policy/toolmanifest.ts  the tool manifest, isFree, mailView
src/policy/toolsseen.ts  tool names runs have seen
src/policy/webaddress.ts  plain-address check for opening a page
```

### src/tenants/

Friends: registry, routing, capabilities, who pays.

```
src/tenants/capabilityset.ts  derives a capability set (nothing stored)
src/tenants/connections.ts  which accounts a friend connected
src/tenants/errors.ts  causes and fixes of failed model calls
src/tenants/haiku.ts  oneShot: small one-off model calls
src/tenants/keynotice.ts  the shared key's problems, as a fact for the owner
src/tenants/payer.ts  Payer and mayRun: who pays, may it run
src/tenants/registration.ts  registration requests: limits and expiry
src/tenants/removal.ts  removing a friend, idempotent
src/tenants/tenantroute.ts  who is this sender? the door for non-owners
src/tenants/tenants.ts  registry of people, capability names, her folder
src/tenants/tenanttools.ts  the owner's tenant administration tools
```

### src/intake/

The intake page, one-time links, OAuth, MCP proxy.

```
src/intake/googleoauth.ts  Google as an OAuthProvider
src/intake/intakelinks.ts  single-use setup links
src/intake/intakepurposes.ts  PURPOSES: profile, card, google, notion
src/intake/intakeserver.ts  the intake page (separate loopback process)
src/intake/intakestore.ts  write-only way into OpenBao
src/intake/intaketools.ts  `get_setup_link`, `setup_status`
src/intake/mcpproxy.ts  the credentialed MCP proxy
src/intake/notionoauth.ts  Notion: discovery, client, rotating refresh
src/intake/oauth.ts  PKCE, state and callback shared by services
```

### src/memory/

Notes, search, the dream's planner, the journal reader.

```
src/memory/dreamapply.ts  snapshots, applying a plan, undo
src/memory/links.ts  facts about the pages: broken links, orphans, the same person twice (for the dream and the doctor)
src/memory/migrate.ts  the one-time move of the flat notes to pages (temporary)
src/memory/dreamplan.ts  which dream proposals may apply (pure)
src/memory/journalread.ts  reads journal lines; `/today`; archive list
src/memory/notes.ts  notes: classes by folder, listing, reading, path guard, forget, the code-made `MEMORY.md`
src/memory/search.ts  ranked search over log and notes
src/memory/searchindex.ts  the per-conversation FTS5 index
src/memory/searchtext.ts  text folding and stemming
```

### src/tasks/

Tasks, repeat rules, meetings and routines.

```
src/tasks/grouptasks.ts  a group's `/tasks`, "saved for the group" line
src/tasks/meetings.ts  recorded meetings and prep rules
src/tasks/remind.ts  reminder planner and facts (pure)
src/tasks/render.ts  items as lines, `/tasks`, task facts
src/tasks/taskspage.ts  a conversation's task list as a web page (with tick-off, date and pin buttons)
src/tasks/quickdate.ts  reads a date or time out of quick-added text ("Fix bike tomorrow at 3pm"); one pure function, shared by the page script and the server
src/conversation/linkedpage.ts  the server of a conversation's web pages (cards, tasks): whom a link opens for, the PIN, headers, limits, what a POST must bring
src/conversation/donepage.ts  a conversation's page of what was done on its own (the journal by day, with undo where code can reverse it)
src/tasks/repeat.ts  repeat rules (pure, DST-safe)
src/tasks/maildecisions.ts  the looks' last decision per inbox mail, and the fact block every run with mail is handed
src/tasks/routines.ts  the one planner and record of routine notes, and the look's routine facts
src/tasks/store.ts  items and task_events: all mutations
src/tasks/when.ts  local dates and wall times
```

### src/cards/

Learning cards: the deck, each learner's progress, the practice page's link.

```
src/cards/store.ts  cards, card_progress, card_reviews: all reads and writes
```

### src/secrets/

OpenBao client, admin, Keychain.

```
src/secrets/keychain.ts  macOS Keychain through `security`
src/secrets/openbao.ts  OpenBao client (KV v2, loopback, pinned cert)
src/secrets/openbaoadmin.ts  install, init, unseal, policies, tokens
src/secrets/openbaoservice.ts  the two launchd jobs
src/secrets/secrets.ts  tenant-scoped paths, card for the owner only
```

### src/core/

The bottom: settings, state, events, databases, gate, leaves.

```
src/core/agentstart.ts  start guard: layout, instance.db
src/core/audit.ts  the audit writer
src/core/brief.ts  the clock line of unattended prompts
src/core/budget.ts  spend ledger and spend warnings
src/core/callkey.ts  identity of a tool call
src/core/fsrs.ts  how well a learning card is known and when it is due again (pure; the practice page runs it too)
src/core/loginwatch.ts  when the Claude login ends: read once a day, a fact under three days
src/core/ui.ts  the design system of the web pages (cards, tasks, what was done, the PIN page, the setup links): one stylesheet (ui.css beside it: colours, header, buttons, sheets, lists, sections) one icon set and the pup (pup.svg, pup.js); each page inlines it and adds only its own
src/core/until.ts  the one "until" value of /pause and /quiet: parse, test, words
src/core/notify.ts  notify(key, rule, text): told once / per day / every N ms, and a system matter as a fact for the owner's next run
src/core/contain.ts  `isInside`: path containment
src/core/convdb.ts  assistant.db schema and accessors
src/core/convpaths.ts  the one place that builds data paths
src/core/cooldown.ts  usage-limit cooldown per payer
src/core/db.ts  the SQLite module: WAL, migrations, tx
src/core/deadline.ts  one deadline for a voice reply
src/core/domains.ts  registered domain (eTLD+1)
src/core/events.ts  typed events and `emit`
src/core/eventstep.ts  `stepOf`: audit decision to step
src/core/fence.ts  fences untrusted text as data
src/core/html.ts  HTML to visible text
src/core/instancedb.ts  instance.db schema and accessors
src/core/limiter.ts  at most N jobs, by priority
src/core/log.ts  redacting, rotating agent.log
src/core/logsearch.ts  plain-text search over logs
src/core/logtrim.ts  trims launchd stderr logs
src/core/logwindow.ts  dates for agent.log lines
src/core/looks.ts  the `looks` table
src/core/messages.ts  the conversation log and its compaction
src/core/ownerkey.ts  the owner's key; policy source of a key
src/core/pageapp.ts  the browser's side of those pages: manifest and icons, the service worker (pageworker.js), the outbox of what was done offline (pageoutbox.js), the PIN and dead-link page
src/core/pagelinks.ts  the secret links of a conversation's web pages (cards, tasks): make, renew, resolve; the PIN, its wrong tries and the unlocked devices' pass
src/core/paths.ts  repo root and default data dir
src/core/pause.ts  the pause switch (a kv row, fails safe)
src/core/preset.ts  preset loader, validation, templates
src/core/reaction.ts  `[[react: 👍]]` markers
src/core/silent.ts  the `[[silent]]` marker and its slipped forms (`SILENT`, `(silent)`)
src/core/redact.ts  keeps numbers and credentials out of logs
src/core/requirelayout.ts  layout guard for CLIs and the intake page
src/core/retention.ts  retention registry and scheduler
src/core/rotate.ts  size-based log rotation
src/core/rungate.ts  the gate of model runs
src/core/runkind.ts  who a run is for and whether someone waits (RunKind)
src/core/sanitize.ts  text sanitiser and `LIMITS`
src/core/settings.ts  every tunable, validated at start
src/core/sleep.ts  the "Mac slept" signal
src/core/state.ts  atomic file access (writeFileAtomic)
src/core/timezone.ts  a conversation's clock, quiet hours and the one set of time formatters
src/core/timing.ts  per-turn timing line
src/core/toolclean.ts  cleans tool results
src/core/told.ts  told(db, key, once | perDay | everyMs): the one record of what was told
src/core/warmslot.ts  one warm model process slot
src/core/welcome.ts  the one-time welcome fact
```

### src/core/sinks/

Event sinks.

```
src/core/sinks/auditsink.ts  event to audit rows (friends wordless)
src/core/sinks/journalsink.ts  event to journal lines
src/core/sinks/metricssink.ts  look to its `looks` row
```


## Development

`npm test`, `npm run typecheck`, `npm run lint`, `npm run check:secrets`, `npm run check:isolation`, `npm run check:unused`, and `npm run doctor` for a running install. Commit style and gates are in `CONTRIBUTING.md`. The pure modules (`policy`, `markdown`, `guards`) carry the safety-critical logic and are where tests concentrate.

Back to the [README](../README.md) · [Setup](SETUP.md) · [Safety](SAFETY.md) · [Adapting](ADAPTING.md)
