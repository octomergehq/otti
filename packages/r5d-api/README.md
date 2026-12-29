# @ricsam/r5d-api

Octomerge's TypeScript client for its API: `OctomergeClient`, with a typed method for each route that `otti` uses, and
the helpers Octomerge's clients share.

`@ricsam/r5d-api` is the client's working package. People install its front door, `@octomerge/api`, which re-exports
this package's main entry and its `model-efforts` entry, at exactly the same version. The manual describes the client
in [TypeScript API client](https://docs.octomerge.dev/cli/api-client).

This package names its client, its errors, types and helpers after r5dctl: `R5dctlClient`, `R5dctlApiError`,
`R5dctlProject`, `R5DCTL_GROUP_CHOICES`, `r5dctlErrorCode` and so on. `@octomerge/api` exports each of them also under
Octomerge's name, `OctomergeClient`, `OctomergeApiError`, `OctomergeProject`, `OCTOMERGE_GROUP_CHOICES`,
`octomergeErrorCode`, the same class, type or value, and this README uses those. A program that imports this package
itself uses its own names, as the example under [The configuration file](#the-configuration-file-and-otti_-variables)
does.

## Install

From Octomerge's npm registry, npm.octomerge.dev:

```bash
npm install @octomerge/api --registry https://npm.octomerge.dev
```

The client runs on Node.js and Bun and sends its requests with the global `fetch`, or with the one you pass.

`@octomerge/api` has the main entry and `model-efforts` only. This package's other modules, such as
`client-connection` below, are entries of `@ricsam/r5d-api` alone (`@ricsam/r5d-api/<module>`): a program that
imports them installs it the same way, `npm install @ricsam/r5d-api --registry https://npm.octomerge.dev`.

## Usage

```ts
import { OctomergeClient } from "@octomerge/api";

const client = new OctomergeClient({
  baseUrl: "https://octomerge.dev",
  apiKey: process.env.OTTI_API_KEY,
});

const projects = await client.projects.list();
const sessions = await client.projects.sessions.list(projects[0]!.id, { branch: "main" });
const overview = await client.sessions.conversationOverview(sessions[0]!.id, { view: "skeleton", tail: 12 });
```

Each method returns its route's answer, typed, and throws `OctomergeApiError` for a response that isn't a success
([Errors](#errors)).

## Authentication

`new OctomergeClient(options)` takes:

- `baseUrl`: the server, `https://octomerge.dev` when omitted. A credential belongs to the server that issued it.
  `https://r5d.dev`, Octomerge's former address, keeps working.
- `token` or `apiKey`: the credential, sent as `Authorization: Bearer <credential>` (`token` when both are set). A
  device sign-in or an agent credential goes in `token`, an API key in `apiKey`. `setToken(...)`, `setApiKey(...)`
  and `setBaseUrl(...)` change them later.
- `headers`: headers sent with every request. With `authMode: "headers"`, a trusted server-side caller that
  authenticates with them, such as with a session cookie, needs no credential. In the default mode, `"bearer"`, a
  request that needs a credential throws `OctomergeApiError` with status 401 before it is sent when there is none.
- `fetch`: the `fetch` that sends the requests; the global one when omitted.

The credentials, by their prefix:

- An account credential, `otti_<public id>_<secret>` (`r5d_<public id>_<secret>` in the earlier format): an API key,
  created under Settings → CLI & API or with `otti auth api-key create`, or a device sign-in, which `auth login` of
  `otti`, `otti-worker` or `otti-browser` saves on a machine for all three. A saved sign-in in the earlier format is
  swapped for the current one by `swapEarlierFormatCredential` (`@ricsam/r5d-api/client-login`), as the clients do at
  their start, once the server issues the current format.
- An agent credential, `otti_agent_…` (`r5da1.…` in the earlier format), which an agent's shell receives as
  `OTTI_TOKEN`. It reaches what the user's own credentials reach with Full access, apart from the web app's own chat
  routes.
- A team API key, `otti_team_…`, which reads what is shared with one team and nothing else
  ([Team integrations](#team-integrations)).

### Access

An account credential allows what the person approving its sign-in, or the creator of the API key, chose:

| Scope | Allows |
| - | - |
| `browser` | Connecting a browser (`otti-browser start`). |
| `remote` | Connecting a remote (`otti-worker start --remote`). A remote whose sign-in allows no more gets none of your secrets. |
| `remote:secrets` | A remote whose commands get your secrets, but never the agent credential. Implies `remote`. |
| `agents` | Connecting a computer as an agent host with Octomerge Connect, and nothing else. |
| `r5dctl:read` | The API's reads, for otti and scripts. |
| `r5dctl:write` | The API's changes too, such as starting agents on any worker. Implies `r5dctl:read`. |
| `full` | Everything the account can do: all of the above, connecting a worker with a workspace and managing sign-ins and API keys. New ones wait for the owner's approval. |

An API key created without `scopes` allows `r5dctl:write`. A request the credential doesn't allow is refused with
403, and its message names the missing access and how to add it. The main entry exports this vocabulary:
`CREDENTIAL_SCOPES`, `credentialAllows(scopes, need)`, `describeCredentialScopes(scopes)`,
`parseCredentialScopeArgument(value)` (the CLIs' `--access` values: `browser`, `remote`, `remote:secrets`, `otti`,
`otti:read` and `full`) and `clientRequestedScopes(client, options?)` (what each client's `auth login` asks for).

`machineSignOutPlan(signIn, use, "only" | "whole", grantable?)`, also from the main entry, says what signing one
client of a sign-in out does: with `"only"`, the sign-in is narrowed to what the rest of the machine still needs
(`scopesWithout`), or revoked when nothing else needs it; with `"whole"`, it is revoked. The plan lists what the
sign-in loses (`LOSS_TEXT` says each in a sentence), which of its other clients are signed out or stay signed in, and
which remotes become restricted or keep your secrets without Full access.

### The configuration file and `OTTI_*` variables

`OctomergeClient` reads no file and no environment variable. Octomerge's CLIs choose their server and credential with
`resolveClientConnection` (`@ricsam/r5d-api/client-connection`), and a script can do the same:

```ts
import { R5dctlClient } from "@ricsam/r5d-api";
import { defaultClientConfigPath, resolveClientConnection } from "@ricsam/r5d-api/client-connection";
import { readClientConfigFile } from "@ricsam/r5d-api/client-login";

const configPath = defaultClientConfigPath(); // ~/.config/otti/config.json
const connection = resolveClientConnection({
  flags: {},
  config: { path: configPath, explicit: false, values: readClientConfigFile(configPath) },
  environment: process.env,
});
if (connection.refusal) throw new Error(connection.refusal);
const credential = connection.credential;
const client = new R5dctlClient({
  baseUrl: connection.origin,
  ...(credential?.type === "token" ? { token: credential.value } : credential ? { apiKey: credential.value } : {}),
});
```

- The configuration file, which `auth login` of the three CLIs writes, holds one sign-in per server: its default
  server's at the top level (`baseUrl`, https://octomerge.dev when it names none, with `token` or `apiKey`), and other
  servers' in `servers`, keyed by origin.
- The server is the first of: `flags.baseUrl` (the CLIs' `--base-url`), the default server of a file the caller named
  (`explicit: true`, the CLIs' `--config`), `OTTI_BASE_URL`, the default file's `baseUrl`, and https://octomerge.dev.
- The credential is the first of: `flags.token` or `flags.apiKey`, the named file's sign-in for that server,
  `OTTI_TOKEN` or `OTTI_API_KEY`, and the default file's sign-in for that server.
- A named file replaces the environment and the default file. A file's sign-in only goes to the server it was saved
  for.
- `OTTI_TOKEN` and `OTTI_API_KEY` count as issued for `OTTI_BASE_URL` (https://octomerge.dev when it is unset): an
  agent's shell inherits `OTTI_BASE_URL` and `OTTI_TOKEN` for the server the agent runs on. When the server chosen is
  another one, the connection holds a `refusal` instead of a credential, and no other credential takes its place.

`@ricsam/r5d-api/client-login` is the sign-in the CLIs run: `loginClient` (the device authorization flow, which saves
the approved credential in the configuration file), `clientAuthStatus`, `clientLogout` and `runClientAuthCommand`.

## Main API surface

`projectRef` is a project's slug or ID.

- `auth`: `deviceStart({ deviceName, client?, scopes? }, { upgrade? })`, `devicePoll(requestId, { deviceCode })`,
  `deviceVerify({ userCode })`, `deviceApprove({ userCode, scopes? })`, `deviceDeny({ userCode })`, `status()` (the
  credential's user and `scopes`), `logout()` (revokes the credential for every client that signed in with it),
  `devices.list()`, `devices.revoke(id)`, `apiKeys.create({ name, scopes? })`, `apiKeys.list()`, `apiKeys.revoke(id)`,
  `credentials.update(id, { scopes })` (narrows a device sign-in or an API key; it never adds access).
- `account`: `status()` (setup readiness: models, workers, browsers, plan and access), `getSettings()`,
  `instructions.get()`, `instructions.set(content)`, `instructions.delete()`, `environment.save(entry)`,
  `environment.revoke(id)`, `environment.delete(id)`, `gitIdentity.get()`, `gitIdentity.set({ identity?, coAuthor? })`,
  `browsers.list()`, `browsers.setDefault(browser)`, `browsers.shutdown(browser)`, `browsers.forget(browser,
  defaultBrowser?)`, `workers.list()`, `workers.setDescription(label, description)`,
  `workers.setCommandSlots(label, commandSlots)`, `workers.shutdown(label, { requestId, signIn })`,
  `workers.remove(label, { requestId, signIn, deleteFiles, force? })`, `workers.removal(id)`; and
  `agentFiles.readAccountInstructions()` and `agentFiles.readProjectInstructions(projectRef)` (the account's AGENTS.md,
  or a project's private one, with its `sha256`).
- `projects`: `list()`, `create({ slug, remote })`, `describe(projectRef)`,
  `update(projectRef, { gitIdentity?, gitCoAuthorEnabled?, icon? })`, `rename(projectRef, { slug, wait? })`,
  `delete(projectRef, { wait? })`, `archive(projectRef, { wait? })`, `unarchive(projectRef, { onlyPrimary?, branches? })`,
  `instructions.get(projectRef)`, `instructions.set(projectRef, content)`, `instructions.delete(projectRef)` (the
  project's private AGENTS.md, [below](#account-instructions-and-environment)).
- `projects.remote`: `get(projectRef)`, `connect(projectRef, { remote })`, `sync(projectRef, { use? })`,
  `checkAccess(projectRef)`, `importRepository(projectRef)`, `retryImport(projectRef)`, `setUrl(projectRef, url)`,
  `remove(projectRef)`. A `remote` is `{ type: "none" }`, `{ type: "ssh", url, key }`,
  `{ type: "https", url, username?, token? }` or `{ type: "repository", provider, repositoryId }`. `checkAccess` reads
  the remote, tests write access with a dry-run push and records what it found, and starts no import (a provider's
  remote is checked by its repository ID). `importRepository` imports the repository of an SSH or HTTPS remote being
  set up: it checks access as `checkAccess` does, and a check that can't read the repository starts nothing (409
  `remote_unreadable`); the import runs in the request and goes on in the background past its wait. `setUrl` changes
  the URL of an SSH or HTTPS remote while its import hasn't started, keeping its key or token; an HTTPS remote is
  checked again at once, and neither starts the import.
- `projects.branches`: `list(projectRef, { archived? })`, `describe(projectRef, branch)`,
  `create(projectRef, { requestId, branchName, source, workingTree, wait? })`, `delete(projectRef, { branches, wait? })`,
  `describeDeletion(projectRef, branchId)`, `archive(projectRef, { branches, wait? })`,
  `previewArchive(projectRef, { branches })`, `unarchive(projectRef, { branches })`, `files(projectRef, branch, { path? })`,
  `fileContent(projectRef, branch, path)`, `remote(projectRef, { filter?, q?, limit? })`,
  `readRemote(projectRef, { force? })`, `resolveRemote(projectRef, { name?, url? })`.
- `projects.env`: `get(projectId)`, `update(projectId, variables)`, `remove(projectId, names)`.
- `projects.sessions`: `list(projectRef, { branch?, mine? })`, `create(projectRef, { branchName, name? })`,
  `start(projectRef, input)` ([below](#branches-and-new-worktrees)).
- `sessions`: `describe(sessionId)`, `status(sessionId)`, `update(sessionId, { name })`, `delete(sessionId)`,
  `children(sessionId)`, `recent({ limit?, worker?, project?, since?, until?, subagents?, folder? })`,
  `prompt(sessionId, input)`, `answerQuestions(sessionId, input)`,
  `answerEnvRequest(sessionId, input)`, `dismissRequest(sessionId, input)`, `requests(sessionId)`,
  `drafts(sessionId)`, `saveDraft(sessionId, input)`, `discardDraft(sessionId, draftId)` ([below](#drafts)),
  `resume(sessionId, { requestId, confirm: true, group? })`, `stop(sessionId, { subagents?, parent?, reason? })`,
  `compact(sessionId, { requestId, instructions? })`, `detach(sessionId)`, `setWorker(sessionId, { worker, wait? })`,
  `archive(sessionId, { confirm?, team? })`, `unarchive(sessionId, { team? })`, `archived({ project? })`.
- Conversations: `sessions.conversation(sessionId, { format?, includeTools?, includeSystem?, items? })`,
  `sessions.conversationOverview(sessionId, { view?, tail? })`, `sessions.lastConversationMessage(sessionId)`,
  `sessions.inspectConversationNode(sessionId, nodeId)`,
  `sessions.inspectConversationWork(sessionId, workId, { detail?, calls?, polls? })`, `sessions.events(sessionId, { signal? })`,
  `sessions.moveConversationHead(sessionId, nodeId, { subagents?, branch? })`,
  `sessions.forkConversation(sessionId, nodeId, { name? })`,
  `sessions.files.list(sessionId, { cursor?, limit? })`, `sessions.files.read(sessionId, { id } | { path, nodeId? }, { signal? })`,
  `sessions.workItems.list(sessionId)`, `sessions.workItems.add(sessionId, { url, label?, shortLabel?, title?, icon? })`,
  `sessions.workItems.remove(sessionId, url)`, `sessions.publication.get/publish/unpublish(sessionId)`, and
  `search({ q, project?, branch?, session?, since?, until?, kinds?, mine?, limit?, cursor? })`, which searches the
  conversations you read.
- `workspace`: `status()`, `sync({ worker? })`, `reset({ worker?, confirmed: true })`,
  `recoverHydration({ worker, transactionId, confirmed: true })`, `startOperation(input)`, `operation(operationId)`,
  `sessions.start({ prompt, worker?, model?, effort?, speed?, daybreak?, provider?, requestId?, parentSessionId?, draft? })` (a
  conversation in the account workspace).
- `processes`: `list({ project?, branch?, session?, subagents?, worker? })`,
  `history({ project?, branch?, session?, worker?, limit? })`, `inventory(filters?)`, `historyInventory(filters?)`,
  `inspect(runId, { includeUnavailable? })`, `log(runId, { tail?, grep? })`, `stop(runId)`, `release(runId)`,
  `stopSession(sessionId, { subagents? })`; and `transfers.list(sessionId)`, `transfers.cancel(sessionId, operationId)`.
  While a worker isn't reporting, `list` and `history` are refused (409), and `inventory` and `historyInventory` answer
  with its processes as it last reported them (`stale: true`, at `observedAt`), `complete: false` and the worker in
  `unavailableWorkers`. `inspect` with `includeUnavailable` does the same for one process: `outputError` says why its
  output could not be read.
- `claims`: `acquire({ topic, sessionId?, scope?, ttlSeconds?, note?, notify? })`,
  `renew({ topic, generation, sessionId?, scope?, ttlSeconds? })`, `release({ topic, generation, sessionId?, scope? })`,
  `list({ sessionId?, topic?, scope? })`; and `checkouts.path({ sessionId?, projectId, branchName })`.
- `folders`: `list()`, `contents({ within?, chats? })`, `create({ name, icon?, parent?, before?, chats?, projects?, id? })`,
  `update(folderId, { name?, icon?, parent?, before? })`, `delete(folderId)`,
  `place(folderId | null, { chats?, projects? })` ([below](#folders)).
- `sidebar`: `get({ today? })`, `save(sections | null, { from?, today? })` ([below](#sidebar-sections)).
- `schedules`: `create(projectRef, { requestId, worker, worktree, prompt, timing, model?, effort?, speed?, daybreak?, provider?, parentSessionId? })`,
  `list({ project?, worker? })`, `remove(scheduleId)`.
- `models.list({ project?, branch? })`, `skills.list({ session?, project?, branch? })`,
  `mcpServers.list({ session?, project? })`, `gitProviders.listRepositories(provider)`,
  `gitProviders.createRepository(provider, { name, description?, visibility? })`.
- `operations`: `wait(operationId, { waitMs?, signal? })`, `cancel(operationId)` ([below](#operations-that-wait)).
- `shares`, `teams` and `public`: [Work items and shares](#work-items-and-shares),
  [Conversations published to the web](#conversations-published-to-the-web) and [Team integrations](#team-integrations).
- Helpers: `isOctomergeOperationQueued(value)`, `octomergeAnswerLost(error)`, `octomergeErrorCode(error)`,
  `octomergeChoiceRefusal(error)`, `DEFINITE_SERVER_REFUSAL_CODES`, `describeRequester(requester)`, `sessionLinkTarget(value)`,
  `sameServerOrigin(left, right)`, `verifyTeamWebhookSignature(body, signatureHeader, secret)`,
  `signTeamWebhookPayload(body, secret)`, `branchNameProblem(name)` (why a branch name is refused, or null),
  `folderPaths(folders, projectSlug)` (each folder's path), `teamProjectName(key)`, `teamProjectKey(name)`,
  `FOLDER_PLACES_MAX`, `ICON_COLORS`, `ICON_COLOR_NAMES`,
  `MESSAGE_MAX_CHARACTERS` with `messageLength(text)`, `MESSAGE_SENDER_MAX_LENGTH`, `COMPACTION_REFUSAL_CODES`,
  `AGENT_MESSAGE_KINDS`, the model efforts below, the drafts' limit `OCTOMERGE_SESSION_DRAFTS_MAX`, and the stop
  and continue choices' `OCTOMERGE_SUBAGENT_CHOICES`, `OCTOMERGE_PARENT_CHOICES`, `OCTOMERGE_GROUP_CHOICES`,
  `OCTOMERGE_BRANCH_CHOICES`, `OCTOMERGE_STOP_REASON_MAX_CHARS` and `OCTOMERGE_CHOICE_REFUSAL_CODES`
  ([below](#stop-and-continue-choices)).

### Models and efforts

`model` is a model ID that `models.list(...)` returns: every model the account's enabled providers offer, each with
its `provider`, the `efforts` it accepts and its `defaultEffort`, a `description` written for agents, and `default`
marking the model sessions of the project and branch asked about (else the account's) run on without one. `effort` is
one of the model's efforts; omitted, its default. `provider` (a provider's name) is needed only when two enabled
providers offer the same model ID. The efforts are `MODEL_EFFORTS` (`none`, `minimal`, `low`, `medium`, `high`,
`xhigh`, `max`), exported with the `ModelEffort` type, `isModelEffort`, `modelEffortSchema` (zod) and
`MODEL_EFFORT_LABELS`, also from `@octomerge/api/model-efforts`. `sessions.describe(...)` returns the `model`, `effort`
and `provider` the session runs on now, with its `speed` and `daybreak` when they aren't the default.

Codex, through Octomerge Connect, offers two more options for the models that OpenAI offers them for on the signed-in
ChatGPT account:

- `speed: "fast"`, its Fast mode, for a model whose `speeds` list it: faster answers at twice the price. Every model
  runs at `standard` without it.
- `daybreak: true`, OpenAI's Daybreak, which refuses less in authorized security work, for a model whose `daybreak` is
  `choice`. Where it is `always`, OpenAI keeps it on.

Naming one for a model that doesn't offer it is refused (400 `model_option_unavailable`). `MODEL_SPEEDS`,
`ModelSpeed` and `ModelRunOptions` (`effort`, `speed` and `daybreak`) are exported too.

### Input to a session

Prompts, answers and dismissals are input to an existing session: without a `model`, `effort`, `speed` or
`daybreak`, the session keeps its current model and options. A supplied `model` changes the session's model from that
input on, with the options supplied with it, and an option alone keeps the model with that option (`speed: "standard"`
and `daybreak: false` turn one off). Omit them for reports from one agent to another. `projects.sessions.start(...)`
without a `model` runs on the branch's default model.

`sessions.prompt(sessionId, input)` takes `prompt` and `requestId`, and optionally, besides `model`, `effort`,
`speed`, `daybreak`, `provider` and the worker options below:

- `delivery`: `steer` (the default: the agent reads it after its next tool result), `queue` (held until the agent's
  turn ends) or `force` (it replaces the agent's current tool round);
- `kind`: one of `AGENT_MESSAGE_KINDS` (`direction`, `question`, `answer`, `report`, `notification`), what the
  message asks of its recipient;
- `sender`: a display title above the message, at most `MESSAGE_SENDER_MAX_LENGTH` (200) characters. It is a label,
  not an identity: the recipient also sees the sending session's verified ID and name;
- `group`: `all` or `this`, needed while a Stop that reached other sessions too holds the session
  ([Stop and continue choices](#stop-and-continue-choices)). `answerQuestions(...)`, `answerEnvRequest(...)` and a
  `dismissRequest(...)` that tells the agent take it too.

A message has at most `MESSAGE_MAX_CHARACTERS` (200,000) characters, counted by `messageLength(text)`: an emoji counts
once. So do the prompt of a new session, a draft, a schedule and a queued job, and the answers of one reply together. A
longer one is refused with 400 `message_too_long` before anything exists for it: put longer text in a file the agent can
read, and name the file in the message.

An input reaches the session on the worker it runs on now and never moves it (`OctomergeInputWorker`). `worker` only
checks: when the session runs on another worker, or on none, the input is refused with 409
`recipient_on_another_worker` (marked `rejectedBeforeAdmission`) and nothing is delivered or moved. `moveTo` moves an
idle or stopped session to that worker first, then delivers the input; the session's agent reads that it moved, under
the message's sender. A session without a worker takes input only with `moveTo` (409 `recipient_without_worker`). Pass
at most one of them. Nothing else rebinds a session implicitly: `sessions.setWorker(...)` is the explicit rebind of a
stopped session (it publishes the current worker's workspace, synchronizes the target, and answers once the session is
switched), and a running agent moves itself with its `switch_worker` tool.

`sessions.prompt(...)`, `answerQuestions(...)`, `answerEnvRequest(...)` and `dismissRequest(...)` answer
`messageDelivery: { messageId, queueId, status, blocker, worker, move }`:

- `worker` is the worker the input was accepted on, and `move` is `{ from, to }` when `moveTo` moved the session first
  (`from` is null when it had no worker), else null.
- `messageId` is the input's ID; `queueId` is its queue key, or null once it has left the queue.
- `status` is `queued`, `starting`, `started`, `steered`, `forced` or `blocked`; `recorded` for a retry of a request
  that was already accepted, which starts nothing new; and `quiet` for a quiet dismissal, which closes its request
  without telling the agent.
- `blocker` says why accepted input can't start yet: `pending_tool_replay` (with `pendingToolNames`), `manual_stop`,
  `model_failure`, `worker_recovery`, `interactive_input`, `explicit_continuation_required` or
  `workspace_remediation`. `superseded_message` marks an obsolete notice that was discarded. Input on its way has
  `blocker: null`.

Read these fields rather than infer execution from HTTP success or from the recipient's run status. Repeat an
uncertain prompt with the same `requestId` and body.

### Operations that wait

Workspace operations run in the request and answer with their outcome: `projects.branches.create(...)`,
`projects.branches.delete(...)`, `projects.branches.archive(...)`, `projects.rename(...)`, `projects.delete(...)`,
`projects.archive(...)`, `sessions.setWorker(...)` and a `newWorktree` start of `projects.sessions.start(...)`. When a
precondition that clears by itself does not hold (a conversation of the branch still running, the target worker
offline or stopped for remediation, storage restarting), `wait: false` refuses at once with the reason and its `code`
(409), and `wait: true` waits for it. Without `wait`, the credential decides: a person's credential is refused at once,
an agent's waits.

A wait that outlasts the request answers `202` `{ status: "queued", operationId, condition: { kind, message }, message }`
(`isOctomergeOperationQueued`; the branch deletions and archives answer it per branch): the operation runs as soon as the
condition clears. `operations.wait(operationId, { waitMs })` waits up to `waitMs` (at most 60 seconds) for its
outcome: `waiting`, then `completed` with its `result` or `failed` with its `error` and `code`; a settled outcome is
handed over once. `operations.cancel(operationId)` cancels one that still waits, and none of it runs; one whose
condition cleared already runs, and is refused with 409. An agent's session also receives the outcome as a wake
(`operation_completed`). Repeating the original request with the same identity continues the same operation instead of
starting another one.

A person's queued operation (a credential without an agent session) is bound to its reader: each
`operations.wait(...)` renews a one-minute lease on it and runs it once its condition changed. Read again at once after
each answer and within seconds after a failed read; once nothing has read it for a minute, the server cancels it (none
of it runs) and `operations.wait(...)` answers 404 `operation_not_found`. If a read's answer was lost before that 404,
the read may have run the operation: repeat the original request, which answers its outcome or queues it again.

### Branches and new worktrees

`projects.branches.create(...)` creates a branch in the request. Its `source` is either
`{ type: "worktree", branchName }`, Octomerge's copy of another branch as last synchronized from its checkout (a
worker publishes a change once it notices it, usually within seconds), with `workingTree: "carry"` (its commit and its
uncommitted changes, as `git switch -c` takes them) or `"clean"` (its commit only); or `{ type: "remote", branchName }`,
a branch of the project's remote, fetched when the branch is created (`"clean"` only). It answers the ready branch
(`status: "ready"`, never a commit hash), the refusal with its reason and `code` (such as `branch_exists` or
`source_not_synchronized`), or `202` `queued`. Every worker receives the branch's files and installs its checkout
itself. Repeat a lost answer (a network error, a 502 or 504, a 503 that doesn't say nothing changed) with the same
`requestId`: the server continues the same creation and answers its outcome.

`projects.sessions.start(...)` takes `worker`, `prompt`, `requestId`, optionally `model`, `effort`, `speed`,
`daybreak`, `provider`, `parentSessionId` (a session to notify when the run ends) and `draft` ([below](#drafts)), and either an existing
`worktree`, or a `newWorktree` with a `source`, a `workingTree` and optionally `wait`. A `newWorktree` start creates its
branch first, as `projects.branches.create(...)` does (it may answer `202` `queued`), then starts the session. A
`"clean"` request is refused, rather than carried, when the selected worker is too old for it. Poll
`sessions.status(...)` until the run is queued, running, failed or stopped before following `sessions.events(...)`, an
async iterable over the session's server-sent events (`/api/sessions/:sessionId/events`); abort its `signal` to stop.
Reusing the same `requestId` and body is idempotent.

`projects.branches.delete(...)` deletes 1 to 100 branch incarnations (`{ branchName, branchId }`, as
`projects.branches.list` names them) and their sessions in the request, and answers `200 { results }`, one per branch
in request order: `deleted` (with the `sessionIds` it deleted, also for an incarnation that is already gone), `refused`
with its `error` and `code` (the primary branch, the caller's own conversation's branch, a running conversation, a
pending worker switch or launch), `failed` with its `error` and what `remaining` (requesting the deletion again repeats
what remains), `queued` or `pending` (another request is deleting it). A `503 { error, status: "unknown" }` leaves the
outcome unknown: ask again, which continues the same deletion. `projects.branches.describeDeletion(projectRef, branchId)`
reports a deletion's state. `projects.branches.archive(...)` answers the same way (`archived`, `refused`, `failed` or
`queued`), and `previewArchive(...)` says what archiving would do, changing nothing.

`projects.branches.list(...)` returns the live branches, each with its stored `state` (primary, merged, own work, how
it stands against the remote, review; null for a name that only has sessions) and what an unfinished deletion left
(`deletion`); `archived: "include"` adds the archived branches, and `"only"` lists them alone. A live branch the server
could not give its checkout is listed by `workspace.status()` (`accountWorkspace.checkoutProblems`), not on the branch.

### Sessions

`projects.sessions.list(...)` returns only top-level sessions: yours, and those shared with your teams or with you
on the project's repository, each with its `owner` and `shared` (`mine: true` leaves them out). `sessions.children(id)`
returns a session's direct subagents, across projects, branches and workers. Both answer `OctomergeSessionListEntry[]`
with `projectId`, `projectPath`, `branchName` (null for account workspace children), `parentSessionId`, `childCount`,
the live `runState` and timestamps, sorted by `updatedAt`, newest first, then by ID. Counts leave out hidden, deleted
and other users' children and ignore the branch filter. A session without children answers `[]`; one that is missing
or not readable answers 404. Lists and conversation reads never wake an agent.

`sessions.status(...)` reports the run, not Git: `sourceBranch` and `workingTree` say where a new worktree came from
and whether it carried uncommitted changes (both null for a run on an existing worktree). Read a branch's state with
git in its checkout. While a new worktree is provisioning, `provisioningQueuePosition` and `provisioningQueuedAt` say
where the worker's branch creation stands in its queue and since when; a worker that sends no receipt leaves them out.

`sessions.status(...)` also answers `model` (`OctomergeSessionModel`; older servers omit it): the model, effort and
provider the conversation's head runs on. Its next model step runs on it, and a resume, or an input that names no
model or option, keeps it. `speed` and `daybreak` are there when they aren't the default. It is what the latest input on the path that ends at the selected head chose (a message's
selection, or a Resume's), else the default model of the project and branch (the account's, for a workspace
conversation), and it follows the head: a message that changes the model, a Resume that chooses one, or a head moved
back to an earlier turn changes it.

- `state`: `resolved` (it runs on `id` at `effort` on `provider`; `effort` is null for a model that takes no effort),
  `unavailable` (what the head selects can't run: a deleted provider or model, an effort the model doesn't take, no
  provider set up; its next model step is refused, `reason` says why, and `id`, `effort` and `provider` are what it
  names, null where they can't be determined) or `unknown` (the conversation's history can't be read right now:
  `reason` says why, and nothing is known).
- `source`: `input` when an input on the head's path chose the model; `default` when none did, so the default model
  runs, and follows that default.
- `provider` is absent on a teammate's or a published session, whose reader never sees the owner's connections.

A queued input that will change the model carries `model` in `queuedInputs.items[]` (`OctomergeQueuedInputModel`:
`id`, `effort`, `speed?`, `daybreak?`, `provider`): what the conversation runs on once that input is delivered. Inputs are delivered in
order, each from what the one before it left.

`sessions.detach(id)` detaches a subagent from the session that started it: it becomes a top-level session
(`parentSessionId` null in lists, `detachedFrom: { sessionId, at }` in `sessions.status(...)`), whose turns and
questions no longer reach that session. It answers `detachedFrom` (the former parent, its name and when), `changed`
(false for a retry of an accepted detach), `parentNotified` (the former parent was working and was told once) and
`sharedWith` (teams that read the session only through a session above it, which now read it through a share of its
own; `sharedWithMembers` names the teammates it was shared with that way). A session that was never a subagent answers 409 `not_a_subagent`.

`sessions.dismissRequest(...)` dismisses an open question or environment request without answering it, as the chat's
Dismiss does: the one `toolCallId` names, else the newest. Its `note` reaches the asking agent; `quiet` closes it
without telling the agent. `sessions.requests(...)` lists a session's questions and environment requests and what
became of each. `sessions.compact(...)` asks the session to compact its context, with optional `instructions` for the
summary; a refusal answers 409 with one of `COMPACTION_REFUSAL_CODES`, and a retry with the same `requestId` answers
what the first request did. A session a Stop holds compacts at once and stays stopped (`compaction.stopped`), and a
resume continues it from the fresh context. `sessions.resume(...)` resumes a stopped session once the user authorized
it; its `resume.status` is `queued`, `applied` or `blocked`, and with `group: "all"`, `group` says what each session
stopped together with it did. A session that went back to waiting or to idle there is `applied` at once, without a
run, and `resume.restored` (`waiting` or `idle`) says so: its status's generation is still the one its Stop ended.

### Folders

The folders of the user's sidebar, for chats of any project, projects and other folders; nobody else sees them. A chat is
in one folder or in none, by its main session, with its subagents. A project's folders hold that project's chats alone.
What may not go somewhere is refused with 409 `folder_not_allowed` or `folder_of_another_project`, and nothing changes.

`folders.list()` answers the `folders`, each parent's in their order, and the `projects` that are in one, a team project as
`repo:<repository key>`. `folders.contents()` answers what the sidebar shows of them, without archived projects, and adds
each folder's `path` and `chatCount`, and with `chats: true` its `chats`, the user's own and those teammates share, the
latest active first. `folders.place(folderId, …)` moves chats, named by any
of their sessions, and projects into a folder, and `folders.place(null, …)` out of theirs, at most `FOLDER_PLACES_MAX` of
each. It answers `moved` (each chat's main session with the folder it came `from`, null for none; not those already there)
and `missing` (chats that are gone, or not the user's to see). A `parent` is `{ folderId }`, `{ projectId }` (an ID or a
slug) or null, the top level; an `icon` is `{ color?, emoji? }` with a color of `ICON_COLORS`, all of it: what is left
out is automatic. `create` with the same `id` again finds the same folder.

`sessions.recent({ subagents: false })` lists each chat once, by its main session, as active as the latest of its
subagents, and `sessions.recent({ folder: "none", since: "7d" })` this week's chats that are in no folder.
`sessions.recent(…)`, `sessions.describe(…)` and `projects.sessions.list(…)` say each one's `folder` (`id`, `name` and
`path`; null for none).

### Sidebar sections

The sections of the user's own sidebar, which its layout My own shows, the same on every device; nobody else sees them.
Each has a `name` and a `rule`, and a chat is in the first section whose rule it fits. `rest` says what stands after
them for the chats no rule fits: their folders and projects (`by: "project"`) or one list (`by: "time"`), under a
`name`; null, and those chats are not in the sidebar. The words of a rule are in the CLI's README and in `otti sidebar
--help`.

`sidebar.get()` answers the `sections`, null while the user has none of their own; the `initial` ones the layout shows
then; the `inbox` ones of the layout Inbox; and `before`, what the sections were before the last change. Of the sections
that show it has `chats`, how many chats are in each now, by its ID, and by `rest` how many no rule fits; `taken`, those
without a chat because the ones that fit are in sections above them; and `inNames`, the words of a rule that are looked
for in the chats' names. `today` is when the user's day began, for `active:today` in a rule; without it, the day in UTC.

`sidebar.save(sections)` replaces all of them, answers like `get`, and refuses what a rule or a name can't be with 400
`invalid_sections`. A section without an `id` gets one from its name. With `from`, the `sections` a change was made of,
it is refused with 409 `sections_changed` when others were saved meanwhile: read them and make the change again. To take
back the last change, save `before`.

```ts
const { sections, initial } = await client.sidebar.get();
const own = sections ?? initial;
await client.sidebar.save(
  { ...own, sections: [{ name: "Open pull requests", rule: "pr:open" }, ...own.sections] },
  { from: sections },
);
```

### Drafts

A conversation holds drafts: messages saved instead of sent, by its owner (in the chat, or with their own credential),
by a teammate with the owner's prompt access, or by an agent with its credential. The chat shows them as chips above
the composer, where the owner, and a teammate with prompt access, reads, edits, sends or discards each one. Nothing
runs until one of them sends a draft: it is then their message, whose input ID is the draft's `id`. Whoever a
conversation is shared with sees its drafts on its page; these calls are its owner's.

- `sessions.drafts(sessionId)` answers `{ session, drafts }`, newest first (`OctomergeSessionDraft`: `id`, `revision`,
  `message`, `attachments`, the model `context` and `workerLabel` it is sent with, `author`, `editedByOwner`,
  `savedBy`, `takenOutBy`, `createdAt`, `updatedAt`). `author` is the agent session that saved it (`{ kind: "agent", sessionId,
  sessionName?, workerLabel? }`, as its credential names it), or null when a person wrote it; `editedByOwner` marks an
  agent's draft the owner changed since, which is the owner's from then on. `savedBy` is the teammate with prompt
  access who saved it last (`{ userId, name, handle }`), null once its owner did. `takenOutBy` is the teammate who took
  the draft out of the conversation's queue, where it waited as a message, until its owner saves it.
- `sessions.saveDraft(sessionId, { id, expectedRevision, message, model?, effort?, speed?, daybreak?, provider?, worker? })` answers
  `{ session, draft, created }`. With `expectedRevision: null` it creates draft `id` (a UUID of your choosing): a retry
  with the same `id` and content answers the draft it created (`created: false`), and other content under that `id`
  is refused. A number replaces exactly that revision of draft `id`: read the draft first, and a revision that moved
  meanwhile is refused rather than overwritten. The model, its options and `provider` resolve as for
  `sessions.prompt(...)` (an option alone: the model the conversation runs on now, with it); `worker` is the worker the message is
  sent to (sending it to another worker than the conversation's moves the conversation there, as the chat's worker
  menu does), null for the conversation's. What a save leaves out, a new draft doesn't name, and a replacement keeps
  from the draft, its files too. A draft saved with the API carries text only.
- `sessions.discardDraft(sessionId, draftId)` answers `{ session, draftId, discarded }`; `discarded` is false when
  the draft was gone already (sent or discarded).
- An agent's credential replaces and discards only the drafts its own session saved, and only until a person changes
  them. Refusals answer 409 with the reason: another writer's draft, a revision that moved, a conversation that holds
  `OCTOMERGE_SESSION_DRAFTS_MAX` (50) drafts already, an `id` already used or already sent as a message.
- `projects.sessions.start(...)` and `workspace.sessions.start(...)` with `draft: true` create the conversation with
  the prompt as its draft instead of sending it, and nothing runs until the owner sends it. The receipt names the draft
  (`draft: { id, revision }`); the workspace start's receipt then has no `input`.

### Stop and continue choices

A Stop, and every input that continues a stopped session (a prompt, an answer, a dismissal that tells the agent, a
resume, a move of the conversation's head), can mean more than one thing in an orchestration of agents. Wherever it
does, the request says which: nothing is chosen by default, and a request that leaves a choice open is refused before
anything happens. A choice that doesn't apply is accepted and ignored.

- `sessions.stop(sessionId, { subagents?, parent?, reason? })`. `subagents` (`OCTOMERGE_SUBAGENT_CHOICES`) is needed
  when the session has subagents at work (queued, running, waiting or blocked, at any depth): `stop` stops them too;
  `continue` stops only this session and leaves them working, and their reports wait for it until it is continued.
  `parent` (`OCTOMERGE_PARENT_CHOICES`) is needed when the session is a subagent and the session that started it isn't
  the one stopping it: `tell` tells that session, with `reason` if you give one (the user's words, at most
  `OCTOMERGE_STOP_REASON_MAX_CHARS`, 2,000 characters; a person's credential only); `quiet` doesn't tell it and takes no
  `reason`, and the stopped session's status says it was paused quietly.
- `group` (`OCTOMERGE_GROUP_CHOICES`) is needed to continue a session that was stopped together with other sessions (by
  a Stop that reached them all, a database restore's Stop, or a model failure that spread from a subagent to the
  sessions above it): on `sessions.resume(...)`, and while such a Stop holds the session, on `prompt`,
  `answerQuestions`, `answerEnvRequest` and a `dismissRequest` that tells the agent (a quiet one takes no `group`).
  `all` continues every one of them, each resuming, going back to waiting or back to idle, and removes the stop
  notices they left; `this` continues only this one, which reads the notices of those that stay stopped. A resume with
  `group: "all"` answers what each did as `group` (`OctomergeGroupContinueResult`: `resumedSessionIds`,
  `restoredWaitingSessionIds`, `restoredIdleSessionIds` and `removedStopNoticesCount`).
- `sessions.moveConversationHead(sessionId, nodeId, { subagents?, branch? })` moves the conversation's head to a
  recorded node: only the transcript moves, and with `branch: "switch"` the conversation's branch; files and commits
  never change. `subagents` is needed when subagents the session started after that node are still working or stopped
  (`stop`: the working ones stop quietly and the stopped ones stay stopped; `continue`: they keep working or continue,
  and report when they finish), and `branch` (`OCTOMERGE_BRANCH_CHOICES`) when the conversation was on another branch at
  that node: `switch` back to it, or `stay`.

`sessions.status(...)` says which choices a Stop and a continuation of the session need, as `choices`
(`OctomergeSessionChoices`; older servers omit it): `stop` (`OctomergeStopChoicePlan`: the `workingSubagents` a Stop with
`subagents: "stop"` reaches, empty when there is no such choice, and the `parent` a Stop tells unless it is `quiet`,
null when there is none to ask about), `continue` while the session is stopped (`OctomergeContinueChoicePlan`: the
`group` stopped together with it, with what continuing them all does to each session and why one can't continue now;
the `subagents` and the `branch` a move of its head concerns) and `pausedQuietly`.

A request that leaves a choice open answers 409 `stop_choice_required` or `continue_choice_required`, and one whose
sessions changed since they were seen `continue_choices_changed` (`OCTOMERGE_CHOICE_REFUSAL_CODES`); nothing was
recorded. `octomergeChoiceRefusal(error)` returns such a refusal's body (`OctomergeChoiceRefusal`), else null: `error` says
what to choose, `required` names the choices left open and `choices` what each concerns. A continuation's `required`
can also hold `confirmPendingToolReplay`: continuing would run interrupted tool calls again, which only a resume
confirms, so a prompt or an answer with `group: "all"` is refused there, and `sessions.resume(...)` with
`group: "all"` continues them.

```ts
import { octomergeChoiceRefusal } from "@octomerge/api";

try {
  await client.sessions.stop(sessionId);
} catch (error) {
  const refusal = octomergeChoiceRefusal(error);
  if (refusal?.code !== "stop_choice_required") throw error;
  // refusal.required: the choices left open; refusal.choices: the subagents at work and the parent they concern.
  await client.sessions.stop(sessionId, { subagents: "continue", parent: "tell" });
}
```

### Work items and shares

`sessions.workItems.*` manages the tracker items a session works on, which Octomerge shows as badges on it: `url`
(the item's link and identity: adding a URL the session has replaces that item's attributes, `replaced: true`),
`label` (`acme/api#42`; without one, Octomerge labels the URL itself), `shortLabel` for compact rows (`#42`; the label
when absent), `title` and `icon` (`issue`, `pull-request` or `link`, the default). A session has at most 20 (409
`work_item_limit`); `remove` answers `removed: false` when the session had no item with the URL.

`shares.create(...)` shares a session (with the subagents it starts), a branch or a project read-only with a team the
user is a member of: `{ scope: "session", team, sessionId }`, `{ scope: "branch", team, projectId, branchName }` or
`{ scope: "project", team, projectId }`. It answers `201` with `created: true` for a new share, and `200` with
`created: false` for one that existed. An account workspace conversation is shared by session alone: it has no project
or branch (`shares.list({ sessionId })` answers `project: null` for it). `shares.list(...)` returns the shares that
cover a session (`{ sessionId }`), or those of a project and one of its branches (`{ projectId, branchName? }`), with
the branch's page on each team (`branchPages`). An agent's own credential (`OTTI_TOKEN` in its shell) does all of this
for any of the user's sessions, branches and projects, and reaches the team routes, as the user's own credentials do.
`shares.createForMembers({ sessionId, members: [{ team, member }], email })` shares a session with specific members of
teams instead of a whole team, each by handle or account ID, all or none of them (404 `member_not_found`); `email` tells
those it is newly shared with. `shares.list({ sessionId })` names them as `members`, apart from the teams' `shares`.
Where the server sells plans, a team without the Team plan shares only a few sessions at a time, with the whole team or
with members of it (402 `team_share_limit`, whose message names the ones it shares), and no whole branch or project (402
`team_plan_required`). Shares there are already stay.
The manual describes sharing in [Teams](https://docs.octomerge.dev/platform/teams).

### Workers and browsers

`account.workers.remove(label, { requestId, signIn, deleteFiles, force? })` removes a worker or remote. Its sign-in
changes as `signIn` says: `"only"` takes away this machine's access, `"whole"` signs the whole machine out (see
`machineSignOutPlan` in [Access](#access)), and `"keep"`, for a worker that is offline, leaves it as it is. The worker
leaves the account's lists, and a connected one whose release takes the removal first publishes what it can, stops for
good and, with `deleteFiles`, deletes its data directory; `force` goes on although it couldn't publish everything. The
call answers once the removal is persisted (or 409 with a `code` such as `keep_needs_offline` or `removal_active`),
and `account.workers.removal(id)` follows it to its end: `status` `succeeded`, or `failed` with `phase` `paused` when
the worker couldn't publish everything and nothing changed.

`account.browsers.shutdown(browser)` asks a connected browser, by its ID or label, to shut down: it takes the request
with its next poll, stops after its current browser action as Ctrl+C stops it, and exits with code 78; it stays on the
account's lists, disconnected, and nothing else changes. The browser's summary in `account.browsers.list()` says
whether its release takes the request (`shutdownSupported`) and holds the request while it is under way (`shutdown`,
null once that process reported its stop or another one registered); a browser that is offline, or whose release can't
be asked to stop, is refused (409 `client_offline`, `shutdown_needs_update`).

`account.browsers.forget(browser, defaultBrowser?)` forgets an offline browser, by its ID or label: it leaves the
account's lists until it registers again, and conversations that chose it use the default browser again. Forgetting
the default browser while others remain needs `defaultBrowser`, the new default (409 `default_browser_required`); a
connected browser is refused (409 `client_live`): shut it down first. Its sign-in stays: change it with
`auth.credentials.update`, `auth.devices.revoke` or `auth.apiKeys.revoke`, or it can come back. `otti account
browsers shutdown` and `remove` do these steps in that order.

## Conversations published to the web

`sessions.publication.*` publishes one of the user's conversations to the web, as the **Share…** dialog's **Anyone
with the link** does: anyone with its link (`url`, `<origin>/p/<id>`) reads it, with its subagents, read-only and
without signing in, and search engines don't list it ([Publish a chat](https://docs.octomerge.dev/platform/publish-chats)).
`get` answers `{ sessionId, published, url, publication, inherited, removal }`: `publication` (`{ id, publishedAt, code }`)
is its own, `inherited` (`{ sessionId, sessionName, depth, publishedAt, code }`) the nearest session above it whose
publication covers it, and `removal` (`{ reason, removedAt, inherited, sessionName }`) says that an administrator took
it off the web, with their reason: `publish` then answers 403 `publication_removed` until one allows it again. `code`
says whether visitors read its branch's code and Git too. `publish(sessionId, { code })` publishes it, without the code
unless `code` is true (published already, it changes that alone, or nothing without `code`; the route answers `201` for
a new publication, `200` otherwise); `unpublish` ends its own (`unpublished: false` when it had none), after which its link
answers as for a conversation that doesn't exist. An agent's credential reads and unpublishes, as the user's own do,
but never publishes: `publish` refuses it with 403 `agent_publish_forbidden`, since putting a conversation on the open
web is the user's call in the app.

`public.sessions.*` reads a published conversation as anyone with its link does, in the format of `sessions.*`, and
sends no credential, so a client without one reads it too:

```ts
import { OctomergeClient, sessionLinkTarget } from "@octomerge/api";

const anyone = new OctomergeClient({ baseUrl: "https://octomerge.dev" });
const target = sessionLinkTarget("https://octomerge.dev/p/SESSION_ID"); // { sessionId, origin }
const { session, publication } = await anyone.public.sessions.info(target!.sessionId); // whose it is, what publishes it
const overview = await anyone.public.sessions.conversationOverview(target!.sessionId, { view: "skeleton" });
```

The reads are `info`, `conversation`, `conversationOverview`, `lastConversationMessage`, `inspectConversationNode`,
`inspectConversationWork`, `status`, `events`, `children` and `files.list`/`files.read`. A publication shows what a
team member sees, so they read what `teams.sessions.*` reads of a shared session, in the same format: `conversation`
gives the tool definitions too (`includeTools`). Its owner's instructions stay out: `includeSystem` gives a line that
says that the system prompt isn't shown. `info` answers the session as a
team reads it (`{ id, name, projectSlug, branchName, workspace, repositoryKey, owner, parentSessionId, execution,
status, agentRunning, agentWaiting, workItems, archived, createdAt, updatedAt, path }`, with `projectSlug` and
`branchName` null for an account workspace conversation), the publication that covers it (its own, `depth` 0, or that
of the session `depth` levels above it that started it), its parent and direct subagents a publication covers, how
many others it has (`unreadableSubagents`) and its branch's `review`. `children` lists its subagents as
`OctomergeSessionListEntry` with `owner`, their project and branch (`projectPath`, `branchName`) and `published: { path }`;
`files` lists and reads the recorded files anyone may open. `inspectConversationWork` takes a shell run's outcome from
the conversation only. A conversation that isn't published answers 404 `conversation_not_found`, as one that doesn't
exist; too many reads from one address answer 429 `rate_limited`.

`sessionLinkTarget(value)` returns the session a conversation's link names, `{ sessionId, team?, origin?, node? }`:
`/p/<id>` (published), `/t/<team>/s/<id>` (a team's page, with its team), `/b/<project>/<branch>/chat/<id>` and
`/workspace/chat/<id>` (the owner's chat), or a `…/file` page after one of them, as a path or an absolute http(s) URL
(with its `origin`), and a bare session ID as it is; null for anything else. A message's link, as a chat's Copy
reference copies it, is its chat's link with `?item=<id>` (a search match's has `?match=<id>`): `node` is that node.
`sameServerOrigin(left, right)` says whether two origins are one server's: the same origin, or a server's host and its
legacy host (`r5d.dev` for `octomerge.dev`, `stage.r5d.dev` for `stage.octomerge.dev`).

## Team integrations

`client.teams.*` reads what is shared with a team: with a team API key (`otti_team_…`, which a team admin creates on the
team's Integrations page, `/t/<team>/integrations`), which reads exactly what the whole team reads (never a session
shared with some of its members alone) and is refused (403) on every write and every route outside the team, or with a
member's own credentials, an agent's (`OTTI_TOKEN`) included. `team` is the team's URL name (`acme` in `/t/acme`) or its
ID.

```ts
const client = new OctomergeClient({ baseUrl: "https://octomerge.dev", apiKey: process.env.OCTOMERGE_TEAM_KEY });

const { sessions, cursor } = await client.teams.sessions.list("acme", {
  workItem: "https://github.com/acme/api/issues/42",
  status: ["running", "waiting_for_input"],
});
const overview = await client.teams.sessions.overview("acme", sessions[0]!.id); // the skeleton view by default

for await (const event of client.teams.events.follow("acme", { after: cursor })) {
  // session.shared, share.revoked, session.status, session.updated, branch.review_request,
  // branch.archived, branch.unarchived, session.archived, session.unarchived
}
```

- `teams.get(team)`: the team, how you read it (`access`: `member` or `api_key`) and `cursor`, its newest event.
- `teams.sessions.list(team, filters?)` and `teams.branches.list(team, filters?)`: the shared sessions, and the shared
  branches with their sessions, work items and pull request, each with a `cursor`. Both take `remote`, `branch`,
  `workItem` and `status` (one status or several).
- `teams.sessions.get(team, sessionId)` (with its subagents and its branch's pull request) and
  `teams.sessions.overview(team, sessionId, { view?, tail? })`.
- `teams.sessions.find(sessionId)`: through which of your teams you read another member's session, nearest share first,
  and whose it is. Each has `wholeTeam`: false where its owner shares it there with you, not with the team.
- The reads of `sessions.*` for a shared session, in the same format, each with `team` and `sessionId` first:
  `teams.sessions.conversation`, `conversationOverview`, `lastConversationMessage`, `inspectConversationNode`,
  `inspectConversationWork`, `status`, `events`, `children` and `files.list`/`files.read`. A shell run's outcome comes
  from the conversation only.
- `teams.events.list(team, { after?, wait?, limit?, signal? })` and `teams.events.follow(team, { after?, wait?, signal? })`:
  the event feed.
- `teams.sidebar.get(team)` and `teams.sidebar.set(team, projects)`: a member's own choice of the team's projects in
  their sidebar, with their own credentials only.

Sessions carry `status` (`provisioning`, `running`, `waiting_for_input`, `completed`, `failed`, `stopped` or `idle`),
`statusVersion`, `workItems` (`{ url, label, shortLabel?, title?, icon? }`: how Octomerge shows each item, never which
tracker it comes from; find your items by `url`, which the `workItem` filter takes too), `repository`, `owner`,
`teamArchive` (`{ archivedAt, archivedBy, scope }` while its conversation, `scope: "session"`, or its branch,
`"branch"`, is archived for the team, else null; branches carry `{ archivedAt, archivedBy }`) and `links` (`session`:
the team's read-only page; `branch`: the branch's permanent team page). An account workspace conversation shared with
the team works in no project and on no branch: its `projectSlug`, `branchName` and `links.branch` are null and its
`repository` is its owner's workspace (`key` `~<handle>`); `teams.branches.list` leaves it out.

`teams.events.list` is the long-poll feed `GET /api/v1/teams/:team/events?after=<cursor>&wait=<seconds>` (at most 30):
pass the returned `cursor` as the next `after`, ask again at once while `hasMore`, and list the sessions again after
`truncated` (events are kept 30 days); `teams.events.follow` throws `OctomergeTeamEventsTruncatedError` instead. Delivery
is at least once: deduplicate by event `id`, and order `session.status` events by `data.version`. `session.updated`
(`{ sessionId, session }`) reports a session's new work items or name without a new status; ignore it when a newer
status version than its `session.statusVersion` was applied. `branch.archived` and `branch.unarchived` report a branch
archived for the team and back, and `session.archived` and `session.unarchived` a conversation; removing a branch from
the team is a `share.revoked`. Ignore event types you don't know: new ones can be added.

Webhooks get the same event objects, signed in `x-octomerge-signature-256` (`TEAM_WEBHOOK_SIGNATURE_HEADER`):
`sha256=<hex HMAC-SHA256 of the raw body>`. Verify with
`verifyTeamWebhookSignature(rawBody, request.headers.get("x-octomerge-signature-256"), secret)` before parsing.

## Account instructions and environment

All authenticated account credentials, agent credentials included, use the same account API, as far as their access
allows. Each operation applies to the caller's account. Account values reach that account's projects, workspace
chats and connected workers, except a restricted remote (one whose sign-in allows Remote alone); they are never
delivered to another account's workers.

```ts
const settings = await client.account.getSettings();
// settings.entries: id, name, description, kind, secret, configured, updatedAt and the lifetime fields.

await client.account.instructions.set("Run the project checks before reporting completion.\n");
const instructions = await client.account.instructions.get(); // { content, updatedAt, exists }
await client.account.instructions.delete(); // { deleted: false } when there was none

await client.account.environment.save({
  name: "DEPLOY_ENV",
  description: "Default deployment environment",
  kind: "env",
  secret: false,
  value: "staging",
});

const entry = settings.entries.find((item) => item.name === "SERVICE_TOKEN");
if (entry) {
  await client.account.environment.save({
    id: entry.id,
    name: entry.name,
    description: "Authentication for the service API",
    kind: entry.kind,
    // No value: the stored value stays.
  });
}
```

`instructions.set(content)` saves the account's AGENTS.md over the version it read just before, and answers the saved
`{ content, updatedAt, exists }`. When the file changed in between, nothing is written; that, and an outcome it can't
confirm, throw `OctomergeAccountInstructionsError` with the save's `requestId`. Empty content saves an empty file, which
gives agents nothing; `instructions.delete()` removes the file. Instruction edits apply to the next model request,
including later steps of a running agent.

`projects.instructions.get(projectRef)`, `set(projectRef, content)` and `delete(projectRef)` manage a project's private
AGENTS.md the same way, by the project's slug or ID, in the request and with no worker needed. Every conversation in
the project receives it, on every branch, beside the account's and the repository's AGENTS.md: what the project's
agents need but its repository must not hold. It is a file of the account workspace outside every checkout
(`$OTTI_ROOT/project-instructions/<project ID>/AGENTS.md`), never committed; it is private from the repository, not
secret. `set` saves at most 32 KiB of UTF-8 (400 `private_instructions_too_large`), and a conflict or an outcome it
can't confirm throws `OctomergeProjectInstructionsError` with the save's `requestId`.

`getSettings()` answers `{ entries }`, each an `OctomergeAccountEnvironmentEntry` with its `kind` (`env` or `file`) and
whether it is a `secret`. A secret's value is never returned; a plain variable's (`secret: false`) comes as `value`,
unless an administrator set it (`setByAdministrator`). Values and file contents are encrypted at rest. A file entry
binds its name to the path of a protected file on the worker, rather than exposing its contents in an environment
variable; pass the file's contents as `value` (the client reads no local file).

`environment.save(entry)` requires `name`, `description` and `kind`; `secret` defaults to true for a new entry and is
kept when omitted. A new entry may have no value (`value` omitted or null); the CLI requires one. To edit an entry,
supply its `id`: omitting `value` keeps the stored value, and `value: null` revokes it. `environment.revoke(id)`
clears only the stored value and keeps the entry; `environment.delete(id)` removes it. An entry an administrator set
refuses all three with 409 `admin_managed_entry`. These methods take entry IDs: the CLI finds them by name in
`getSettings()`. They answer `{ success }`.

`projects.env.get(projectId)` answers a project's variables by name, each with its `description`, `secret`, `value`
and lifetime; `projects.env.update(projectId, { NAME: { description, secret?, value? } })` sets them and
`projects.env.remove(projectId, names)` removes them.

A value can be at most 128 KB (128,000 bytes of UTF-8), whatever its kind: a larger one is refused with 400
`environment_value_too_large`, which names the entry. What one command gets together, the account's entries and its
project's variables, can be at most 512 KB: a save that takes a command over that is refused with 400
`environment_too_large`, which gives the sizes. `@ricsam/r5d-api/environment-limits` holds the limits.

A project's variable and an account entry can have one lifetime: `expiresAt` (listed as expired from then; nothing
else changes), `deleteAfter` (deleted then) or `ttl` (deleted that long after each new value is saved: a number and
`s`, `m`, `h` or `d`, from `1m` to `366d`, such as `10m`). Reads answer all three, null when unset, and `expired`.
`environment.save(...)` and `projects.env.update(...)` take the three keys: naming none keeps the lifetime, naming one
sets it, and null for all three removes it. `@ricsam/r5d-api/env-lifetime` holds the rules and their wording
(`lifetimeRuleOf`, `parseDuration`, `formatTtl`, `lifetimeText`).

Updates and revocation affect newly admitted commands: dispatched or running commands keep the environment they
started with. Revoking delivery cannot erase copies already made on a worker; revoke or rotate the credential with its
issuer when existing use must stop.

## Errors

A response that isn't a success throws `OctomergeApiError` with `status`, `path` (with its query) and `body`: the
answer's JSON, or `{ raw }` for a body that isn't JSON. Its message is the body's `error`, else
`Request failed (<status>)`. A refusal carries a stable `code` beside its `error`: `octomergeErrorCode(error)` returns it,
or null. Avoid logging credentials, submitted values or error bodies that may hold sensitive data.

Which failures to repeat: `octomergeAnswerLost(error)` says whether an answer was lost, so the operation may have run or
still runs: a network failure (`fetch` throws a `TypeError`), a 502 or 504, or another 5xx whose `code` does not say
nothing changed, such as `operation_continues`. Repeat such a request with the same identity (its `requestId`). A
4xx, a 5xx with a code of `DEFINITE_SERVER_REFUSAL_CODES` (`storage_unavailable`, `storage_busy`, `server_handover`,
`storage_upgrade_required`: nothing was recorded or changed) and one with `rejectedBeforeAdmission: true` are definite
refusals: report them, don't repeat them.

Other errors: `teams.events.follow` throws `OctomergeTeamEventsTruncatedError` (`team`, `after`) when the events after its
cursor are gone; `account.instructions.set` and `delete` throw `OctomergeAccountInstructionsError`, and
`projects.instructions.set` and `delete` `OctomergeProjectInstructionsError` (`requestId`, above). A refusal for a stop or
continue choice left open is an `OctomergeApiError` that `octomergeChoiceRefusal(error)` reads
([Stop and continue choices](#stop-and-continue-choices)).

## Other modules

The modules outside the main entry, entries of `@ricsam/r5d-api` alone, are what Octomerge's clients share:

- `client-connection` and `client-login`: the server, credential and sign-in of the CLIs
  ([above](#the-configuration-file-and-otti_-variables)).
- `env-lifetime` and `environment-limits`: the rules of the environment's lifetimes and sizes
  ([above](#account-instructions-and-environment)).
- `worker-removal`: what the server and a worker say to each other during a removal
  ([above](#workers-and-browsers)).
- The others: the clients' updates, telemetry and protocols with the server.

## Updates

The client doesn't update itself. New releases are published to npm.octomerge.dev, where `latest` names the current
one; update the same way you installed:

```bash
npm install @octomerge/api@latest --registry https://npm.octomerge.dev
```

`@octomerge/api` depends on `@ricsam/r5d-api` at exactly its own version, so the two always match. Fields that newer
servers added are optional in the types, so the client also works with an older server that leaves them out. New team
event types can be added: ignore those you don't know.

## License

MIT License; see the LICENSE file. The license grants no rights to the Octomerge and Otti names or logos, which are trademarks.
