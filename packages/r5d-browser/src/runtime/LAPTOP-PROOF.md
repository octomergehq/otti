# Optional manual check: the keeper with a separate browser

This check runs the [browser keeper](./README.md) on your laptop (macOS or Linux) with a separate test Chromium and
drives it with the two adapters of its configuration, one after the other, as an adapter replacement would. It checks
that:

- a click whose reply was lost is not repeated: the same operation ID returns its original receipt, and the page saw
  exactly one click;
- upload bytes staged through the first adapter stay with the keeper;
- the replaced adapter's epoch is refused;
- the browser process, its run and the tab stay the same.

The check is optional and manual; nothing runs it automatically. It covers a graceful run only: a keeper crash and the
orphaned run it leaves are not part of it.

**Leave your own browser alone.** The `otti-browser` you use, its Chrome, profile and state are not part of this check:
don't stop or start it, attach to its debugging port, copy its profile, or replace globally installed packages.
Everything the check creates lives in one lab directory.

## Preconditions

- A checkout of the source, with its dependencies installed (`bun install --frozen-lockfile --ignore-scripts`), and
  Bun and Node.js on `PATH`. Don't install or upgrade global tools for this check.
- Your ordinary user, not `sudo`. No account, credential, sign-in or signed-in browser is needed.
- A free local port for the test site.

## 1. Prepare the lab

Run this from the checkout's root. Stop at the first error.

```sh
umask 077
# macOS's /tmp is a symbolic link, which the keeper refuses, and its default TMPDIR is too long for the keeper's root.
case "$(uname)" in Darwin) TMP=/private/tmp ;; *) TMP=/tmp ;; esac
LAB=$(mktemp -d "$TMP/bkl.XXXXXX")
PORT=12345   # any free port
printf 'Lab, for the other terminals and the cleanup: LAB=%s PORT=%s TMP=%s\n' "$LAB" "$PORT" "$TMP"
mkdir "$LAB/home" "$LAB/root"

# A separate test Chromium, downloaded into the lab by the checkout's Playwright, never into your Chrome.
PLAYWRIGHT_BROWSERS_PATH="$LAB/pw" bun node_modules/playwright-core/cli.js install chromium
EXE=$(PLAYWRIGHT_BROWSERS_PATH="$LAB/pw" bun -e 'console.log(require("playwright-core").chromium.executablePath())')

# The factory approval (0400), and the keeper's configuration (0600) with two adapters.
printf '{"kind":"isolated-chromium-v1","executablePath":"%s","allowedOrigins":["http://127.0.0.1:%s"]}\n' "$EXE" "$PORT" > "$LAB/approval.json"
chmod 400 "$LAB/approval.json"
DIGEST=$(shasum -a 256 "$LAB/approval.json" | cut -d' ' -f1)
cat > "$LAB/keeper.json" <<EOF
{
  "installationId": "manual-check",
  "userId": "manual-user",
  "instanceId": "manual-keeper",
  "releaseId": "manual-check",
  "root": "$LAB/root",
  "factory": { "approvalPath": "$LAB/approval.json", "sha256": "$DIGEST" },
  "adapters": [
    { "ownerId": "blue-adapter", "token": "$(openssl rand -hex 32)" },
    { "ownerId": "green-adapter", "token": "$(openssl rand -hex 32)" }
  ]
}
EOF
chmod 600 "$LAB/keeper.json"
```

Then write the test site, a page with a button that counts its clicks in the page's title and a file input:

```sh
cat > "$LAB/site.ts" <<'EOF'
const port = Number(process.argv[2]);
const page = `<!doctype html>
<title>clicks: 0</title>
<button style="position: fixed; left: 20px; top: 20px; width: 200px; height: 60px"
  onclick="document.title = 'clicks: ' + (window.clicks = (window.clicks || 0) + 1)">Click</button>
<input id="file" type="file" style="position: fixed; left: 20px; top: 120px">`;
Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response(page, { headers: { "content-type": "text/html" } }) });
console.log(`Test site on http://127.0.0.1:${port}/`);
EOF
```

And the adapters, which speak the keeper's socket protocol directly, one JSON request per connection:

```sh
cat > "$LAB/adapters.ts" <<'EOF'
// Drives a running keeper with the two adapters of its configuration, one after the other.
// Usage: bun adapters.ts <keeper.json> <test site origin>
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomUUID } from "node:crypto";

type Adapter = { ownerId: string; token: string };
const [configPath, site] = process.argv.slice(2) as [string, string];
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const [blue, green] = config.adapters as [Adapter, Adapter];
const socketPath = path.join(config.root, "ledger", "keeper.sock");
const sessionId = "manual-check";

/** One request on its own connection, as the keeper takes it. `dropReply` closes the
 * connection as soon as the request is written, so its reply is lost. */
function send(adapter: Adapter, request: unknown, dropReply = false): Promise<any> {
  const hello = {
    installationId: config.installationId,
    instanceId: adapter.ownerId,
    releaseId: "manual-check",
    role: "browser-adapter",
    protocol: { min: 1, max: 1 },
    capabilities: ["browser-operations.v1"],
  };
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let reply = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => (reply += chunk));
    socket.once("error", reject);
    socket.once("connect", () =>
      socket.write(`${JSON.stringify({ token: adapter.token, message: { hello, request } })}\n`, () => {
        if (dropReply) {
          socket.destroy();
          resolve(undefined);
        }
      }),
    );
    socket.once("close", () => {
      if (dropReply) return;
      try {
        const answer = JSON.parse(reply);
        if (answer.ok) resolve(answer.result);
        else reject(new Error(answer.code));
      } catch {
        reject(new Error("no reply"));
      }
    });
  });
}

const fence = (adapter: Adapter, resourceType: string, resourceId: string, epoch: number) =>
  ({ installationId: config.installationId, resourceType, resourceId, ownerId: adapter.ownerId, epoch });
const user = (adapter: Adapter, epoch: number) => fence(adapter, "browser-user", config.userId, epoch);
const tab = (adapter: Adapter, tabId: string, epoch: number) => fence(adapter, "browser-tab", tabId, epoch);
const operation = (kind: string, operationFence: object, payload: object, operationId: string = randomUUID()) =>
  ({ protocol: 1, installationId: config.installationId, operationId, userId: config.userId, sessionId, kind, fence: operationFence, payload });
const claim = (adapter: Adapter, claimed: object) =>
  send(adapter, { method: "claim", userId: config.userId, fence: claimed, expiresAt: Date.now() + 60_000 });
const execute = (adapter: Adapter, op: object) => send(adapter, { method: "execute", operation: op });
const browserIdentity = () => {
  const runs = path.join(config.root, "runs");
  const [run, ...others] = fs.readdirSync(runs);
  if (!run || others.length) throw new Error(`expected one run in ${runs}`);
  return JSON.parse(fs.readFileSync(path.join(runs, run, "identity.json"), "utf8"));
};
const titleOf = async (adapter: Adapter, epoch: number, tabId: string) =>
  (await execute(adapter, operation("list_tabs", user(adapter, epoch), {}))).result.tabs.find((t: any) => t.tabId === tabId)?.title;
const check = (name: string, ok: boolean, detail: unknown) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(detail)}`);
  if (!ok) process.exitCode = 1;
};

const before = browserIdentity();
const bytes = Buffer.from("synthetic upload bytes\n");

// Blue, epoch 1: a tab, a click whose reply is lost, and staged upload bytes.
await claim(blue, user(blue, 1));
const opened = await execute(blue, operation("open_tab", user(blue, 1), { url: `${site}/` }));
const tabId: string = opened.result.tab.tabId;
await claim(blue, tab(blue, tabId, 1));
const click = operation("mouse_click", tab(blue, tabId, 1), { tabId, x: 120, y: 50 });
await send(blue, { method: "execute", operation: click }, true);
const uploadId = randomUUID();
await execute(blue, operation("upload_begin", tab(blue, tabId, 1), { tabId, uploadId, files: [{ filename: "check.txt", size: bytes.length }], selector: "#file" }));
await execute(blue, operation("upload_chunk", tab(blue, tabId, 1), { tabId, uploadId, index: 0, offset: 0, base64: bytes.toString("base64") }));
await new Promise((resolve) => setTimeout(resolve, 1_000));

// Green takes over with a higher epoch, as a replacement adapter would.
await claim(green, user(green, 2));
await claim(green, tab(green, tabId, 2));
const replayed = await execute(green, { ...click, fence: tab(green, tabId, 2) });
check("the lost click's receipt is returned, not executed again", replayed.state === "completed", { state: replayed.state, reason: replayed.reason });
const title = await titleOf(green, 2, tabId);
check("the page saw exactly one click", title === "clicks: 1", title);
const status = await execute(green, operation("upload_status", tab(green, tabId, 2), { tabId, uploadId }));
check("the staged upload bytes stayed", status.result.files?.[0]?.offset === bytes.length, status.result);
const stale = await execute(blue, operation("list_tabs", user(blue, 1), {})).then(() => "admitted", (error: Error) => error.message);
check("the old adapter's epoch is refused", stale !== "admitted", stale);
const after = browserIdentity();
check("the same browser process and run", after.browserPid === before.browserPid && after.runId === before.runId, { before: before.browserPid, after: after.browserPid });
check("the tab is still there", (await titleOf(green, 2, tabId)) !== undefined, tabId);
await send(green, { method: "release", userId: config.userId, fence: tab(green, tabId, 2) });
await send(green, { method: "release", userId: config.userId, fence: user(green, 2) });
EOF
```

## 2. Run it

Use three terminals, each with `LAB`, `PORT` and `TMP` set to the values the first step printed.

1. The test site: `bun "$LAB/site.ts" "$PORT"`.
2. The keeper, from the checkout's root, in a clean environment that keeps your Chrome settings, proxies and
   credentials out of it:

   ```sh
   env -i PATH="$PATH" HOME="$LAB/home" TMPDIR="$TMP" bun packages/r5d-browser/src/runtime/main.ts --config "$LAB/keeper.json"
   ```

   It prints nothing while it runs, and a failed start prints only its fixed message. Once `$LAB/root/ledger/keeper.sock`
   exists, it is ready.
3. The adapters: `bun "$LAB/adapters.ts" "$LAB/keeper.json" "http://127.0.0.1:$PORT"`.

Expected: six `PASS` lines and no `FAIL`. A headless test Chromium starts with the keeper and runs only the local test
site; the check contacts no other site and doesn't use your own browser. Downloads happen only in the first step.

Then stop the keeper with Ctrl+C: it finishes its work, closes Chromium and deletes its run, so `$LAB/root/runs` is
empty afterwards. Stop the test site with Ctrl+C.

## Report and cleanup

When you report the result, give the source revision, the system and architecture, the Bun version, the `PASS` and
`FAIL` lines, and the first error, redacted. Never share the tokens in `keeper.json`, profile contents or a full dump of
the environment. A failure is something to look into, not a reason to weaken the keeper's private-path checks, change
your own browser, or fall back to a signed-in profile.

After a successful run, remove only the lab you created:

```sh
cd "$TMP"
case "$LAB" in /private/tmp/bkl.* | /tmp/bkl.*) rm -rf -- "$LAB" ;; *) echo 'Unexpected path; not deleting' ;; esac
```

After a failure or an interruption, keep the lab until you have looked into it. Never use `pkill Chrome`, `killall` or a
broad profile cleanup: identify a leftover test Chromium by its exact `--user-data-dir=$LAB/root/runs/<run>/profile`
and its start time before you stop it. Your own Chrome and `otti-browser` stay untouched.

**Scope:** this checks one isolated browser's continuity across adapters. It doesn't migrate an existing signed-in
profile, and it doesn't cover the relay between the browser and workers, whose forwarding sockets don't survive the
replacement of an adapter.
