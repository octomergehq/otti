# Browser keeper (protocol 1)

The browser keeper is an opt-in, independently supervised **Bun** service. It owns one browser and a durable ledger of
operation receipts, and serves short-lived, authenticated adapters over a private Unix socket. An adapter (for example
a server process) can be replaced, or two can take turns as in a blue/green deployment, while the browser, its tabs,
its staged uploads and the outcome of operations in flight stay with the keeper. It runs its own Chromium and never
touches an installed Chrome, a person's profile or the personal client's state. Nothing here deploys or installs a host
service.

The personal client (`otti-browser start`) uses the same `BrowserKeeper` and ledger in its own process, with the
consumption lifecycle described under [Privacy, bounds and limitations](#privacy-bounds-and-limitations).

## API and resource ownership

- `BrowserKeeper(options)` owns a private `BrowserLedger`, a long-lived `BrowserExecutor`, in-flight promises and
  per-resource queues.
- `keeper.handle({ hello, request }, authenticatedPrincipal)` is the callable handler. It uses
  `@ricsam/r5d-api/runtime-protocol` (strict envelopes, ownership fences, negotiation, canonical JSON and the operation
  hash). The principal comes from the authenticated transport, never from `hello`.
- `browserRuntimeExecutor(runtime)` connects the handler to `BrowserRuntime.execute`. Construct and retain that runtime
  **in the keeper**, not in a replaceable adapter: tab IDs, page objects, the cursor, viewport DevTools sessions and
  staged upload targets then outlive adapter replacement.
- `serveBrowserKeeper({ keeper, socketPath, authenticate })` and `callBrowserKeeper(...)` provide a bounded, private
  Unix socket request/reply channel. `authenticate` must independently bind the token to the installation, the user and
  the adapter owner. Each connection carries one JSON request; a disconnect or timeout loses only the reply, not the
  operation. The client never retries automatically.
- `keeper.close()` drains admitted work before closing storage; only the keeper's own maintenance calls it. Closing an
  adapter transport must not call it or dispose of the browser runtime.

One ledger, runtime and socket belong to exactly **one installation and one user**. An immutable identity row rejects
reuse across either boundary, and a process-long exclusive SQLite lock rejects two keepers on one ledger. The
authenticated adapters are trusted lease authorities: they may submit higher epochs obtained from the server's
authoritative claim. The keeper does not verify the server's authorization or a signed claim grant itself, so never
give its tokens to end users or unauthenticated gateways: a compromised authorized adapter can claim higher epochs.

### Requests

Every request comes with a `hello` with role `browser-adapter`, protocol range `{ min: 1, max: 1 }`, capability
`browser-operations.v1`, the keeper's installation, and the adapter's authenticated owner ID as its `instanceId`; the
fence's `ownerId` must name the same owner. Unknown wire fields fail closed.

```text
{ method: "claim", userId, fence, expiresAt }
{ method: "renew", userId, fence, expiresAt }
{ method: "release", userId, fence }
{ method: "execute", operation }
{ method: "inspect", operation }
```

`operation` is the shared `OperationEnvelope`: `kind` is a browser action and `payload` its input object.
`operationId`, `userId`, `installationId` and the optional `sessionId` stay the same across adapter replacements. The
caller **must persist and reuse the ID**, never create a new one on a timeout. Hashes cover these IDs, the kind and the
payload, but not the owner or epoch. Reusing an ID with a different intent, session or target is a conflict. The input
is snapshotted before it is hashed, so a later change by the caller cannot change an admitted effect.

Tab actions require `resourceType: "browser-tab"` and `resourceId === payload.tabId`. `list_tabs`, `list_downloads`,
`get_download`, `delete_download`, `open_tab` and the session actions require `resourceType: "browser-user"`,
`resourceId === userId` and no `tabId` in the input; claim a returned tab separately before acting on it. Operations on
one tab run one at a time, and different tabs run concurrently. User-level actions queue on a separate user resource.
This is **not** a transaction over the whole browser, nor a sandbox that keeps JavaScript from affecting other tabs.

`expiresAt` is an absolute Unix time in milliseconds. A lease has at most five minutes left by default; clocks must be
reasonably synchronized with the server, which remains the authoritative lease owner. A higher epoch revokes the older
epoch's renewals, releases and admissions. The same epoch cannot resurrect an expired or released claim, and claim rows
keep their epoch through a release or restart. Ownership is checked at admission and again right before queued work
starts: a stale queued operation receives `cancelled/stale_before_start`, while an operation already running finishes
and persists its receipt after the takeover.

### Receipts and crash behavior

A receipt holds the protocol, the installation, user and operation IDs, the payload hash, the state,
`resultAvailable`, and optionally the result or a fixed reason code. `inspect` requires the same operation and a
current fence, returns `null` for an unseen ID and never executes anything. `execute` returns or joins the retained
record rather than repeating its effect.

| Situation                          | Behavior                                                                          |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| First execution                    | Commits accepted, then running, before invoking browser code                      |
| Normal completion                  | Commits the receipt before the response                                           |
| Same ID while running              | Joins the keeper's promise; another adapter can inspect `running`                 |
| Lost response, adapter disconnect  | The effect continues with keeper resources; the same ID returns the result        |
| Higher owner epoch                 | Rejects stale admissions; keeps an admitted running effect and its receipt        |
| Keeper crash or restart            | Persisted accepted and running records become `unknown/keeper_restarted`          |
| Executor throws, including timeout | `unknown/executor_uncertain`, without exposing raw page, input or error text      |
| Receipt storage failure            | Fails closed and stops new work; a running record becomes unknown on restart      |
| Expired or oversized result        | Keeps the completion as a tombstone with `resultAvailable: false`; never replays  |

**Unknown never automatically replays clicks, uploads, navigation, JavaScript, or even reads.** It needs external
reconciliation, and any genuinely new intent needs a new persisted ID. This is deduplication and reconciliation, not
exactly-once execution on websites. There is no automatic transition from unknown to retry, and no destructive purge
API.

## Standalone launch

```sh
bun packages/r5d-browser/src/runtime/main.ts --config /private/path/keeper-config.json
```

`otti-browser --config /absolute/private/browser-keeper.json` starts the same service from an installed client.

The configuration must be a private, owned, regular `0600` file. Never put it or the keeper's state in source control,
server logs or artifacts:

```json
{
  "installationId": "installation-id",
  "userId": "user-id",
  "instanceId": "browser-keeper-1",
  "releaseId": "keeper-release-1",
  "root": "/private/bk-user",
  "factory": {
    "approvalPath": "/private/approved-chromium.json",
    "sha256": "REPLACE_WITH_64_LOWERCASE_HEX_SHA256_OF_EXACT_APPROVAL_BYTES"
  },
  "adapters": [
    { "ownerId": "blue-adapter", "token": "REPLACE-WITH-PRIVATE-RANDOM-32-BYTE-SECRET" },
    { "ownerId": "green-adapter", "token": "REPLACE-WITH-DIFFERENT-PRIVATE-RANDOM-SECRET" }
  ]
}
```

Each adapter's token is at least 32 characters, and a configuration names 1 to 16 adapters with distinct owners and
tokens. `startConfiguredBrowserKeeper(configPath)` returns `{ socketPath, identity, close() }`, where `identity` holds a
random `runId`, the `browserPid` (read from Chromium over the DevTools protocol), the `keeperPid`, and the private
profile, download and upload paths. The entrypoint accepts **only** the built-in `isolated-chromium-v1` factory: other
fields, such as a runtime module, fake factories, arbitrary JavaScript modules, executable arguments, profile paths or
DevTools endpoints, are rejected. Low-level fake executors are never a startup default.

The factory approval is a separate **owned `0400` JSON file**, hashed by its exact bytes before it is parsed. Example:

```json
{
  "kind": "isolated-chromium-v1",
  "executablePath": "/absolute/installed/playwright/chromium/chrome",
  "allowedOrigins": ["http://127.0.0.1:12345"]
}
```

The digest pins this declarative approval, not arbitrary imported code. The built-in factory and its Playwright and
`BrowserRuntime` dependencies belong to the trusted keeper release. The executable must already exist and be a
canonical, regular, executable file that its group and others cannot write; its binary is not hashed. The configuration,
the approval and the roots reject symbolic links (in ancestors too), hard-linked files, foreign owners, non-canonical
paths and unsafe ancestor permissions. Owner-only files protect against other OS users, not against malicious code
already running as the keeper's OS user, and `0400` is not a hardware guarantee of immutability.

The `root` must be an existing, empty, private `0700` directory on first use, and at most 48 UTF-8 bytes long:
Chromium's singleton Unix sockets live beneath it, and a Unix socket path is limited to about 104 bytes. An fsynced
marker naming its purpose, installation and user keeps the keeper from adopting a daily-driver Chrome profile, an old
ledger or another identity's root, and a non-empty root without the marker is refused. Every keeper lifetime creates
fresh `runs/<uuid>/{profile,downloads,uploads,home}` directories. The factory launches headless Chromium with
`launchPersistentContext` on that new profile only; it never connects to or copies an existing profile.
`BrowserRuntime`'s resource objects stay in that process across adapters. Only a sanitized `PATH`, `HOME`, `TMPDIR` and
`LANG` reach Chromium, never account credentials or the personal browser's environment.

This factory is deliberately restricted to explicit `http://127.0.0.1:<port>` origins of local test sites. Playwright
blocks page requests to other origins, every WebSocket and service workers, and Chromium's background networking and
sync are disabled. This is a restriction for local use, **not an OS-level egress sandbox or a security boundary against
a hostile browser**. No external or signed-in site works with this factory; broadening its origin policy needs a
separate review.

A graceful shutdown drains operations, closes Chromium while holding the ledger lock, then deletes the run's profile and
media. A keeper crash leaves its run behind as a private orphan for maintenance, and a later keeper never reconnects to,
reuses or replays it: it starts a different browser, profile and context while keeping the ledger's old operation
tombstones. At most 32 leftover runs are allowed before a new start fails closed. The service neither kills orphans it
knows only by PID nor guesses whether an old Chromium is alive: maintenance must verify the exact process and directory
before cleaning up.

The service binds `root/ledger/keeper.sock` (`0600`, its parent `0700`). It removes a stale socket of its own only after
acquiring the exclusive ledger lock. Tokens bind specific adapter owners, are compared as SHA-256 digests in constant
time, and are never logged. The configured tokens are fixed for the keeper's lifetime, so configure every adapter's
token before starting. Live token reload and revocation, and installing a supervisor, are not implemented.

## Privacy, bounds and limitations

- The ledger never stores request payloads (typed text, JavaScript, upload chunks); only hashes and bounded identity
  metadata persist. Raw results are retained privately for replay and **not encrypted at rest**: the OS account is the
  trust boundary. The directory and existing database and journal files are checked for owner-only access, links are
  rejected, and SQLite uses fully synchronous rollback journaling with `secure_delete`. Storage snapshots and backups
  are outside this deletion guarantee.
- Defaults: raw results retained for 24 hours; 16 MiB per result; 64 MiB of retained result bytes in total; 100,000
  operation tombstones; 4,096 claim tombstones; 128 requests in flight or queued; 2 MiB per operation envelope; 64 IPC
  connections and 3 MiB per request frame. The oldest raw results are evicted to meet the byte budget, and timed pruning
  also runs while the keeper is idle. SQLite's file may keep its high-water size, but deleted cells are zeroed. The
  standalone keeper never removes tombstones by age or capacity: reaching a cap rejects new admissions and requires
  explicit archival or reconciliation.
- The personal client's relay has an explicit consumption lifecycle. Once the server durably owns a terminal receipt,
  or its operation has retired it, the server lets the client remove that local receipt and its tombstone. The client
  serializes admission, execution, acknowledgement and deletion for each ID, and every fetched delivery must pass a
  fresh `/admit` check with the server, so a stale delivery cannot execute after it was retired locally. A periodic,
  bounded reconciliation applies the same server-owned rule to receipts left behind by a lost acknowledgement, and
  receipts whose server state is unknown or pending are kept. This retirement is not a generic keeper RPC and doesn't
  change the standalone keeper's pruning.
- `resultAvailable: false` is neither success data nor permission to retry. Large screenshot or artifact results may
  exceed the retention limits; the caller must handle an unavailable replay explicitly.
- `BrowserRuntime` writes the paths of downloaded files and download failures to stdout and stderr: a supervisor must
  send both to private, owner-only storage, not to shared logs. Startup errors here are deliberately generic. The
  runtime's download and upload storage has its own lifecycle, outside the ledger's quotas: incomplete uploads time
  out, and attached bytes remain until their tab closes or the runtime is disposed of. A browser factory must provide
  private, bounded media storage. Upload bytes orphaned by a crash need explicit maintenance; never delete live uploads
  while replacing an adapter.
- Model streams, TCP and forwarding handles, Chrome processes and Playwright handles are not migrated: the runtime must
  stay alive inside this keeper. After a keeper crash, a new `BrowserRuntime` assigns new tab IDs; durable records stay
  inspectable under their old resource fences, but they are not rebound to new tabs, and staged uploads are not
  recovered.
- Not included: server registry or database wiring, installation setup, claim signing, coordination across hosts, and
  migration of forwards or download artifacts. Forwarding sockets do not survive the replacement of a server-side
  adapter; that needs a stable relay connection outside the adapter.

## Manual check

[LAPTOP-PROOF.md](./LAPTOP-PROOF.md) describes an optional manual check on a laptop (macOS or Linux) that runs the keeper
with a separate test Chromium, drives it with two adapters in turn, and leaves your own browser untouched.
