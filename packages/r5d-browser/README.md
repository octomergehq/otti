# r5d-browser

`@ricsam/r5d-browser` is the working package of Octomerge's browser client. It connects a dedicated Google Chrome
profile on your computer, or on a Linux server, to your [Octomerge](https://octomerge.dev) account, so that agents can
open, read and use tabs there, and you can take a tab over remotely from any device.

People install its front door, `@octomerge/otti-browser`, whose `otti-browser` command starts this package at exactly
the same version. This package keeps its own name and its own command, `r5d-browser`, so that installs from before the
front door keep updating themselves: such an install runs `r5d-browser` where this README says `otti-browser`. The
client names itself in its messages by the command that started it.

How to use the browser in Octomerge, from tab links and remote takeover to isolated sessions, secret fills and
downloads, is in the manual: [Browser service](https://docs.octomerge.dev/get-started/browser) and
[Run the browser on a Linux server](https://docs.octomerge.dev/get-started/browser-container). This README covers the
client itself.

## Requirements

- Google Chrome (stable).
- Bun 1.4 or newer, which installs and runs the client.
- Node.js 18 or newer with npm: Node runs the command's launcher, and npm installs automatic updates.
- macOS, Windows, or Linux with a display ([Platforms](#platforms)).

## Install

Octomerge's packages come from its own npm registry, npm.octomerge.dev:

```sh
bun install --global --backend=copyfile --exact @octomerge/otti-browser --registry https://npm.octomerge.dev
```

The install gets Octomerge's current release, and the client updates itself from there ([Updates](#updates)).
`--exact` makes Bun keep exactly that release, so update by running the install again rather than with `bun update`.
With npm: `npm install -g @octomerge/otti-browser --registry https://npm.octomerge.dev`. Settings → Browser shows these
commands for your environment, with the exact version it runs when that differs from Octomerge's current release.

Bun puts the command in `~/.bun/bin` (`bun pm bin -g` names it). Bun's own installer puts that directory on `PATH`, but
a Bun from Homebrew doesn't: add it if `otti-browser` isn't found.

The command is a Node launcher. It starts the client with Bun, which it looks for on `PATH`, then in
`$BUN_INSTALL/bin` and `~/.bun/bin`; without Bun it says how to install it and exits with code 127.

## Sign in

```sh
otti-browser auth
```

`auth` (or `auth login`) signs the machine in with a device code that you approve in the browser. It saves one account
credential for that server in `~/.config/otti/config.json`. This is the same sign-in as `otti auth login` and
`otti-worker auth login`: all three clients on the machine share it, and the browser needs no worker installed or
running. It asks for Browser access, which is all that `start` needs; the person approving may change that.

- A machine whose sign-in already allows Browser needs no second sign-in: `auth` says so and stops. One that signed in
  for less, such as for `otti`, gets Browser added to the same credential in place, so `otti` and a worker there keep
  working.
- The sign-in command that Settings → Browser and the onboarding show carries `--pair <token>`: you approve on that page
  by picking the code the command prints, and no browser opens. The token works once, for 15 minutes.
- `--access <list>` asks for other access: `browser`, `remote`, `remote:secrets`, `r5dctl`, `r5dctl:read` or `full`,
  comma-separated or repeated (not together with `--pair`).
- `--no-open` opens no browser, `--no-qr` prints no QR code, `--device-name <name>` names the credential in
  Settings → CLI & API (the host name by default), and `--json` prints the result as JSON.
- `otti-browser auth status` shows whose sign-in the machine holds and what it allows. `otti-browser auth logout`
  revokes it, for every client on the machine that shares it.

For another server, such as a self-hosted installation, sign in and start with its HTTPS origin:

```sh
otti-browser auth --base-url https://your-environment.example
otti-browser start --base-url https://your-environment.example
```

The configuration keeps one sign-in per server, so browsers for several servers run side by side on one machine, each
with its own state and Chrome profile. `--config <file>` on both commands keeps a server's sign-in in a file of its own
instead.

The server is `--base-url`, else the `--config` file's default server, else `OTTI_BASE_URL`, else the default
configuration's, else `https://octomerge.dev`. The credential is `--token` or `--api-key`, else the `--config` file's
sign-in for that server, else `OTTI_TOKEN` or `OTTI_API_KEY`, else the default configuration's sign-in for that server.
A named `--config` ignores the `OTTI_*` variables, and a saved or inherited credential is only sent to the server it was
issued for: when they don't match, the client stops before contacting anything and names both servers.

## Run

```sh
otti-browser start
```

`start` registers the browser with the server, starts Chrome on the browser's own profile, or reconnects to the Chrome
that the last run left open, and stays connected while agents use it: keep it running. It prints
`Connected to <server> (<version>)`. Ctrl+C or a stop signal disconnects the client after the current browser action
and leaves Chrome's tabs and windows open; `start` with the same options reconnects to them. Before the client has
connected, a stop closes the Chrome that this start opened instead. Chrome, its tabs and the receipts of browser actions
stay on the machine through server deployments and connection retries.

| Option | |
| --- | --- |
| `--base-url <origin>` | The server ([Sign in](#sign-in)). |
| `--token <credential>`, `--api-key <key>` | A credential instead of the saved sign-in. |
| `--config <file>` | A configuration file instead of the default one; it also replaces the `OTTI_*` variables. |
| `--root <path>` | The base of the client's private state, `~/.local/share/otti-browser` by default. The client adds a subdirectory for the server beneath it and resolves symbolic links in the path, so macOS's `/tmp` works. It doesn't change Chrome's `HOME`. |
| `--profile <path>` | The default session's Chrome profile, `chrome-profile` in the state directory by default. Your own Chrome's profile folder is refused. |
| `--chrome-path <path>` | The Chrome executable, instead of the standard installation location. |
| `--open-when-needed` | Open Chrome when an agent first opens a tab, in the background, instead of at the start ([When Chrome opens](#when-chrome-opens)). |
| `--close-browser-on-exit` | Close Chrome, and the Chromes of isolated sessions, when you stop the client. An update's restart still leaves Chrome open. |
| `--no-auto-update`, `--auto-update` | Turn automatic updates off, or back on. The choice is saved ([Updates](#updates)). |
| `--no-keep-awake`, `--keep-awake` | Let the computer go to sleep by itself while agents work on it, or keep it awake again. The choice is the computer's ([Staying awake](#staying-awake)). |
| `--no-passkey-detection` | Keep the passkey script out of pages ([Prompts outside the page](#prompts-outside-the-page)). |
| `-h`, `--help`; `-v`, `--version` | The usage; the version. |

| Environment variable | |
| --- | --- |
| `OTTI_BASE_URL` | The server, when neither `--base-url` nor a `--config` file names one. |
| `OTTI_TOKEN`, `OTTI_API_KEY` | A credential, sent only to the server it was issued for: `OTTI_BASE_URL`'s, or `https://octomerge.dev` when that is unset. |
| `OTTI_BROWSER_CHROME_PATH` | The Chrome executable, when `--chrome-path` isn't given. |
| `OTTI_BROWSER_OPEN_WHEN_NEEDED` | `1` does what `--open-when-needed` does, for a program that starts the client: an earlier release ignores it and opens Chrome at the start. |
| `OTTI_BROWSER_DIAGNOSTICS` | `1` writes connection diagnostics to stderr as `[otti-browser-diagnostic]` lines: counts, codes and categories, never requests, page data or error text. |
| `DEBUG` | Playwright's debug logging. While it includes `pw:protocol`, `pw:*` or `*`, the client refuses secret fills, since that log would print the value. |
| `DISPLAY`, `WAYLAND_DISPLAY` | On Linux, the display Chrome draws on; one of them is required. |
| `OTTI_BROWSER_CONTAINER` | Set to `1` by the container image, so that what the client, `otti` and the app say about a Chrome update speaks of the image. |

Exit codes: 0 after a clean stop; 1 for a failed start or stop and for usage errors; 78 when the credential is missing
or the server refuses it, so that a service manager that restarts failed services leaves it stopped until someone signs
in, and after a shutdown from its settings (Settings → Browser, Shut down or remove…), which stops it as Ctrl+C does
and keeps it on your lists; 127 when the launcher finds no Bun.

### When Chrome opens

Chrome opens when the client starts, and the client stops when you quit that Chrome.

With `--open-when-needed`, as the desktop app starts the client, there is no Chrome until an agent opens a tab. It then
opens in the background, still signed in where it was, and closes after 10 minutes without tabs. It doesn't reopen the
tabs of its last run. When you quit it, the client goes on, and the next tab opens it again. A Chrome that the last run
left open is reconnected to at the start.

### How to tell it from your own Chrome

- Its windows are dark violet, with an octopus in the tab bar. Each isolated session's have a color of their own.
- On a Mac, its icon in the Dock wears the octopus too. The app's name there is still Google Chrome.

The windows' look is a Chrome theme that the client keeps in its state directory and loads into the profile over the
DevTools protocol. The client gives it to a profile once, when Chrome next starts with it, and only while that profile
has Chrome's own look. In a profile you used before, Chrome then says once that it installed the theme, with **Undo**. A
theme you choose in Chrome stays, and so does Chrome's own when you go back to it, with Undo or in Chrome's settings.
Where a company's policy blocks Chrome extensions, the windows have the color without the octopus.

### Staying awake

While agents work in the browser, the client keeps the computer from going to sleep by itself, on battery too: during
their actions and recordings, and while a chat that used the browser in the last 10 minutes is in the middle of a step.
Half a minute after that the computer may sleep again, and at once when the client stops or crashes. The screen may turn
off. Closing a laptop's lid, or choosing Sleep, still puts the computer to sleep.

It is on by default. Its switch, **Keep awake while agents work**, is in the browser's settings (Settings → Browser). It
is one setting of the computer, saved in `~/.local/share/otti-computer/settings.json`, which its worker and Octomerge Connect
share. A server or a container doesn't go to sleep by itself: there the client does nothing.

### State

The client keeps its state per server, in `~/.local/share/otti-browser/<id>/`, where `<id>` is derived from the
server's origin, or in such a subdirectory of `--root`. It must be private to your user: the client refuses a state
directory, state file or `--config` file that other users can access, and names the path and the fix.

- `binding.json`: the browser's registration. A state directory belongs to one account and one installation of the
  server; start with another `--root` to connect the machine as a new browser.
- `chrome-profile/`, `run.lock`, `chrome-session.json`, `chrome.log`: the default session's Chrome profile, the lock
  that keeps a second client off the same state, the running Chrome (for reconnecting) and Chrome's own messages.
- `theme/`: the look of its windows ([above](#how-to-tell-it-from-your-own-chrome)).
- `sessions.json`, `sessions/<id>/`: isolated sessions, each with its own profile, lock, look and Chrome.
- `downloads/`, `uploads/`: the downloads folder and the staging of uploads.
- `ledger/`, `epoch.json`: the receipts of browser actions.
- `cli-updates/`: the saved update choice and the releases that updates installed.

## Platforms

The client runs on macOS, Windows and Linux. A start first checks what the machine needs: the platform, Chrome, the
state directory, the profile and its lock, and a Chrome left open with other settings. A machine that can't run the
browser fails there and leaves no browser registration behind.

**macOS.** Chrome is `/Applications/Google Chrome.app` or `~/Applications/Google Chrome.app`.

- The client's Chrome is the same app as your own Chrome, so the Dock, Applications and Spotlight bring up whichever
  Chrome runs. When the client opens Chrome while your own is closed, the terminal says so; `open -na "Google Chrome"`
  opens your own beside it.
- A new Chrome must start its GPU process, where it draws pages and takes screenshots, within 30 seconds. macOS holds
  that process while it asks whether to open a Chrome downloaded from the Internet that nobody has opened yet, as one
  installed with `brew install --cask google-chrome`: after 3 seconds the client says what it waits for, a click on
  Open on the Mac's screen lets the start go on, and after 30 seconds the start fails and says why. On a Mac that nobody
  watches, remove the mark before the first start (`xattr -dr com.apple.quarantine "/Applications/Google Chrome.app"`);
  once macOS has asked, only an answer on its screen helps.
- When the window server restarts, for example after it crashed and ended the login session, a Chrome left running has
  no window on any screen. The next `start` quits that Chrome (`Browser.close`, then SIGTERM and SIGKILL, only while its
  PID still runs the Chrome the client launched) and starts a new one, which reopens its tabs. An update's restart
  reconnects to it instead.
- Chrome closes no tab while one of its own menus is open, such as a `<select>` list or the context menu of a
  right-click on a page without a menu of its own. A close that Chrome hasn't carried out after 10 seconds returns
  `browser_tab_close_pending`, and Esc pressed in that Chrome lets it through.

**Windows.** Chrome is `chrome.exe` under Program Files, Program Files (x86) or `%LOCALAPPDATA%`
(`Google\Chrome\Application`). The client uses the Windows API through Bun's FFI.

- State is in `%USERPROFILE%\.local\share\otti-browser`. A `--root` that other accounts can read is refused, with the
  `icacls` command that makes it private.
- Windows doesn't draw the tabs of a minimized window, so agents' windows stay on the screen as ordinary windows behind
  yours, and requests to minimize one are refused.
- Ctrl+C, or closing the console window, disconnects the client and leaves Chrome open.
- [On Windows](https://docs.octomerge.dev/get-started/browser#on-windows) in the manual covers installing Bun and
  Node.js, and starting the client when you sign in.

**Linux.** Chrome is `/usr/bin/google-chrome-stable`, as Google's .deb and .rpm packages install it, unless
`--chrome-path` names another.

- Chrome needs a display, `DISPLAY` or `WAYLAND_DISPLAY`. On a server, run the [container image](container/README.md),
  which brings a virtual display and the seccomp profile that Chrome's sandbox needs in Docker, or start the client on
  a virtual display yourself, for example `xvfb-run -a otti-browser start`.
- Chrome runs with `--password-store=basic`, so it needs no desktop keyring, and with `--disable-dev-shm-usage` when
  `/dev/shm` holds less than 512 MiB.
- Chrome has no updater of its own there. The client compares it with the newest stable in Google's apt repository at
  start and once a day, and says once for each newer version what to do.
- Nobody sits at a server's display, so tab links can't bring a tab to the front there: remote takeover is the way to a
  tab.

## Updates

`otti-browser start` updates the client by itself. While connected, it checks once a minute for the release the server
selects. It downloads a newer release with npm, from the npm registry the server names (npm.octomerge.dev for
Octomerge), into `cli-updates/` in its state directory, and verifies it against the release's package digests. After
the current browser action, once no dialog or other interaction is unfinished, the client restarts into it and
reconnects to the same Chrome, whose windows, tabs and page state stay. Off macOS it restarts only into a release whose
package names its platform. A failed download leaves the running version in place and is retried after five minutes.

Updates change neither Google Chrome nor the globally installed command: later starts run the release the update
selected, and installing another version with Bun or npm starts that version instead.

`--no-auto-update` saves an opt-out for this server and state directory, and `--auto-update` saves an opt-in that
replaces it; a start without either keeps the saved choice, and updates are on when none was saved. A client run from
source (version `development`) keeps updates off unless you pass `--auto-update`.

To update by hand, press Ctrl+C and wait for **Disconnected**, run the install again (`npm install -g …` for a client
that npm installed), then run `otti-browser start` with the same options. Chrome stays open meanwhile, and browser
tools are unavailable until the client reconnects. Tab IDs survive the restart while Chrome stays open; element refs
and incomplete uploads don't, so agents read the page again.

## Connection and failures

The client keeps running when the server can't be reached: no network, a refused or timed-out connection, a gateway
error, or something other than the server answering. It retries soon at first, then every 15 seconds, for as long as it
runs. Once the connection has been gone for 10 seconds it prints `Lost the connection to <origin>: <reason>`, and
`Reconnected to <origin> after <time>` when it is back. A start while the server can't be reached, including an
update's restart, waits for it the same way when this browser has registered with that server before, and Ctrl+C stops
the wait. A browser new to the server fails at once, since its server setting may be wrong.

When the server stops accepting the credential, because it was revoked or lacks Browser access, the client says so once
with what to do, keeps Chrome open and retries every 15 seconds. Browser access added to the same saved sign-in lets it
go on; a new sign-in needs a restart.

A start that fails prints its cause as `Browser startup failed: …` and exits with status 1: for example an unsupported
platform, a missing Chrome, state that other users can access, another client on the same state, a server that doesn't
answer as an Octomerge server, or a refused credential (exit code 78), naming where the credential came from. A start
that can't reconnect in time to the Chrome it left open names the tabs that didn't answer, so you know which to close.
A tab that stops answering while the client connects only delays itself: the client lists it as not responding until
it answers. A client that connected and then fails while it stops prints `Browser shutdown failed: …` instead.

## How it works

The client drives Chrome through Playwright over the DevTools protocol. Chrome listens for DevTools on `127.0.0.1`
only, and the client refuses to use a Chrome that exposes `navigator.webdriver`. The client talks to the server over
HTTPS with the machine's account credential: it registers at `/api/personal/resources/register`, then polls
`/api/personal/resources/browser/<id>/poll` for actions and posts their receipts. Each action goes through a local
receipt ledger in the state directory, so a retried action with the same ID returns its first outcome instead of
running again; an action whose outcome is unknown is never replayed by itself.

### Chrome's launch

- **Profiles.** Every server gets its own state directory, so its own Chrome profile, and the sign-ins in that profile
  remain available whenever you reconnect.
- **Flags.** Chrome starts with `--enable-features=WebMCPTesting`, so pages' WebMCP tools work without
  `chrome://flags`, and with
  `--disable-features=PdfGetSaveDataInBlocks,DestroyProfileOnBrowserClose,MacAppCodeSignClone`: the PDF viewer's
  Download button saves through Chrome's downloads, never through a save dialog, and on macOS closing Chrome's last
  window doesn't unload its profile. The last one keeps macOS from warning that your terminal, or the app that runs
  the client, tried to change other apps (App Management): at each start, Chrome otherwise links its own program into
  a temporary folder. `--disable-back-forward-cache` makes Back and Forward load a page again: the client can't work
  with a page that Chrome kept and shows at once. If an earlier Chrome unloaded its profile with no windows left,
  `start` closes it and launches a fresh Chrome on the same profile. A Chrome that an older client started keeps its
  flags until it restarts.
- **Data-breach warnings.** Before Chrome starts, the client turns off the password manager's warning that a password
  appeared in a data breach (`profile.password_manager_leak_detection`) in the profiles it runs. That warning is a window
  of Chrome's own that holds every click and key for the tab, an agent's or a remote takeover's included, until someone
  answers it at the computer. Chrome still offers to save passwords. A Chrome left running keeps its setting until it
  starts again.
- **Chrome replaced on disk.** An installer that replaces Chrome's app while Chrome runs, such as a managed update
  (unlike Chrome's own updater, which installs beside the running version), leaves that Chrome unable to start pages.
  The client keeps running, prints which Chrome was replaced with the version it runs and the version now installed, and
  refuses browser actions that need a page with `chrome_restart_required` until that Chrome restarts: quit the default
  session's Chrome and run `otti-browser start` again (the client stops with its Chrome), or quit a session's Chrome,
  which starts again on the new version at its next tab.

### Input on refs

Ref actions act where a person would. Before a click or hover, a read-only probe (`browser-target.ts`) checks what a
pointer reaches at the ref's position. An element it reaches, or one that is covered, hidden or disabled for now, goes
through Playwright's click, which waits for it. A stand-in, an input that its own widget draws over or that is
transparent or clipped to nothing (the hidden textarea of a code editor, a styled checkbox's native input), is clicked
with trusted mouse input where its widget or label is drawn, and the result reports `standIn`, the point and whether
focus moved into the ref. A ref the page no longer has, a stand-in that something else covers, `form_input` or
`edit_text` replace on a code editor's input, a stale screenshot and a missing option are refusals; a Playwright wait
that runs out is a `browser_target_not_actionable` failure whose message says what held the element. `keyboard_type`
reports the element the text went to, and `inspect` reports what input an element takes and what a pointer reaches
there.

An action that opens a JavaScript dialog returns `blocked` at once, and stays pending until the dialog is answered,
however late: Chrome holds what the client sends the page while the dialog is open, so the action settles once the
answer comes, not when Playwright's own timeout runs out. A ref click or hover then reports `completed`; `form_input`,
`edit_text` replace and `upload_attach` report `completed` when the field or input holds what was set; a navigation
reports `cancelled` after a dismissed beforeunload prompt, else `completed` once its document has loaded.
`browser_handle_dialog` returns that outcome as `originalAction`, and `browser_events` records it as an `action` event.

An agent's right-click, ContextMenu key or Shift+F10 opens the page's own menu but never Chrome's, which agents can
neither see nor close: while it runs, a listener on each frame's window prevents the `contextmenu` event's default
unless the page did, and the result's `contextMenu` says when only Chrome's menu would have opened.

### Prompts outside the page

- **Passkeys.** A page's passkey prompt is Chrome's own window, and while it is open Chrome drops every click, key and
  wheel turn sent to the tab. The client adds a script to the pages it runs that reports such prompts: agents' input in
  that tab is refused with `browser_passkey_prompt_open` instead of silently doing nothing, `browser_handle_dialog` with
  `dismiss` cancels the prompt, and a remote takeover shows it and can cancel it. The script wraps
  `navigator.credentials.get` and `create`, which pages can notice; `--no-passkey-detection` keeps it out of pages, and
  then nothing is reported.
- **HTTP sign-ins.** A site behind HTTP Basic or Digest authentication gets Chrome's own sign-in prompt over a blank
  page. In tabs agents use (while an agent acts in a tab, in tabs an agent opened and keeps, and while a tab is taken
  over), the client intercepts document requests (`Fetch.enable` with `handleAuthRequests`) and holds such a challenge
  instead: it becomes a `dialog` event of type `http_auth` with the origin, realm and scheme, the navigation returns
  `http_auth_required`, and `browser_handle_dialog` answers it, with `dismiss` (the site's 401 page) or with `accept`
  naming `usernameEnvName`, `passwordEnvName` and `expectedOrigin`, whose values the server releases to the client once,
  as for a secret fill. A remote takeover shows a sign-in card, and **Bring to front** on a tab link hands the challenge
  back to Chrome's prompt. Tabs you use yourself, proxies and other schemes keep Chrome's prompt.

### Secret fill

A client that announces `browser-secret-fill.v1` executes `fill_secret`. Its request carries only
`{tabId, ref, envName, expectedOrigin}`. After the client has resolved the ref, checked every frame from the field up
to the tab's top against the exact origin, and checked the field, it posts `{instanceId, id, requestHash, origin}` to
`/api/personal/resources/browser/<id>/secret`. The server releases the value once, for that admitted and pending action
of this browser instance, and the client inserts it with `insertText` in Playwright's utility world of the document it
checked. The value stays in that one call: it is never written to the receipt ledger, a file or a log, and later reads
are not masked (a filled text field reads like any other). The keeper mode below has no release endpoint and refuses
`fill_secret`, and so does a client with Playwright's protocol logging on. A client that announces
`browser-http-auth.v1` also gets `{username, password}` from the same release for a `handle_dialog` that signs in to a
site, and sends them in one `Fetch.continueWithAuth` call under the same rules.

### Tab links

On macOS and Windows a client announces `browser-tab-front.v1` and executes `present` with mode `front`: your click on
a tab link in a chat. Its request has no session, so no chat's hold on the tab applies. It acts on the tab's window
through the browser-level DevTools session, never through its page, so an open dialog, an action pending in the tab or
a page that stopped answering doesn't hold it: a minimized window is restored (`Browser.setWindowBounds`, state normal;
any other window state stays), then `Target.activateTarget` selects the tab and activates its window and Chrome. The
result's `foreground` says whether Chrome became the app in front within 1.5 seconds (on macOS from `lsappinfo`, which
needs no permission), or null when the front app can't be read. On Linux, `front` answers unsupported.

### Remote takeover

A client that announces `browser-takeover.v1` streams a tab for a remote takeover: you watch it live and click and type
in it from any device. Once a poll answer carries `takeoverStream: true`, the client opens one WebSocket to
`/api/personal/resources/browser/<id>/stream?instanceId=<instance>` with its account credential, and reconnects with
backoff; every tab taken over rides it (its protocol is the one the server and the web app speak), up to four at once. A tab streams only between
the server's `start` and `stop`: Chrome's screencast while Chrome paints the tab, otherwise a capture every few hundred
milliseconds that is sent only when it changed, with at most two pictures unacknowledged. Input goes through
Playwright's mouse and keyboard. A `configuration.viewport` lays the tab out at the viewer's size through the same
override that `set_viewport` holds, and gives the tab its own size back 15 seconds after the takeover ends. Nothing of
a takeover is written to the receipt ledger or a file.

A client that also announces `browser-takeover-windows.v1` shows the windows that the tab opens, such as a sign-in's
pop-up, in the same stream, when the server's `start` carries `windows`: a new window as soon as it has a page, and when
it closes, the one shown before it. Only windows that the tab opened, or that those opened in turn, ever show: Chrome's
`openerId` says so. The stream's state then lists them, each picture's header names its window, and input names the
window whose picture you saw.

### Isolated sessions

A client that announces `browser-sessions.v1` runs isolated browser sessions: one Chrome per named session, each with
its own profile, so that an agent can be signed in to one site as several accounts at once. The default session is the
browser's own profile at its own paths (`chrome-profile` or `--profile`, `run.lock`, `chrome-session.json`). Each other
session has `sessions/<id>/` under the state directory, with its `chrome-profile/`, `run.lock`, `chrome-session.json`,
`chrome.log` and `tabs.json`; `sessions.json` lists the sessions and the tab IDs of recently ended ones. Downloads,
upload staging and recordings are shared. A browser holds up to 20 sessions besides the default.

`create_session {name}`, `list_sessions {}` and `end_session {session}` address the browser, and `open_tab` takes an
optional `session` (a name or an ID; the default session when omitted). Every other action goes to the session whose
Chrome has its tab: tab IDs are random UUIDs, so at most one session knows one. A session's Chrome starts at the first
`open_tab` in it with `--no-startup-window`, checks `navigator.webdriver` in a background window, and opens its windows
in the background (minimized where the display allows it; on Windows, behind yours), so no window comes in front of
you; `--restore-last-session` keeps its session cookies across restarts. It stops after 10 minutes without tabs, and
after a restart or an update the client reconnects to the sessions' Chromes still running, each on its own.
`end_session` closes the Chrome, then deletes `sessions/<id>/`. The metadata reports `browserSessions` and
`endedBrowserSessions`, with their tab IDs, so that an action on such a tab is refused as `browser_session_ended`, and
each tab names its `browserSession`.

### Downloads

Files that pages download in the browser's Chrome, and files you download in it yourself, go to `downloads/` in the
state directory, not to your Downloads folder; the client prints each saved download's full path
(`downloaded <path>`). A client that announces `browser-downloads.v1` lists that folder a page at a time and deletes
downloads: `list_downloads {limit?, filename?, cursor?}` returns at most `limit` files (1 to 100, 20 by default), newest
first, optionally only those whose name contains `filename` (ignoring case), as `{downloads, total, nextCursor?}`; pass
`nextCursor` as `cursor` for older files. `delete_download {downloadId}` deletes one listed file. Hidden names,
directories and symbolic links are never listed or deleted: screenshots, `run_js` artifacts and page exports are
written as `.r5d-generated-*`. The client deletes downloads 7 days after they were saved and its own files 24 hours
after they were written, at start and then hourly.

### Files to and from a chat

The client advertises `artifactTransfers: true` and `transientReads: true` beside its `capabilities` list. Transfer
actions (`get_download`, `upload_begin`, `upload_chunk`, `upload_status` and `upload_abort`) arrive as transient
requests `{sessionId, action, input}` and run directly, without receipts in the ledger; their results are posted as
`{instanceId, id, requestHash, state, result}` to `/api/personal/resources/browser/<id>/read-result`. `upload_attach`,
which changes the page, goes through the receipt ledger like any other action.

- `get_download` returns one chunk of at most `maxBytes` (512 KiB by default, 8 MiB at most) with its `sha256`;
  `metadataOnly: true` returns no bytes and the whole file's `sha256`.
- An upload has an `uploadId`, belongs to its tab and session, takes 1 to 100 files, accepts identical retries of
  `upload_begin` and `upload_chunk`, and reports `{files: [{filename, size, offset}], attached}` through
  `upload_status`. Staged bytes expire after 30 minutes without use, or when the client restarts; an upload ID that
  expired is refused, never reused for another input. Before attaching, the client hashes the staged bytes again.
  Attached files survive a client restart or update while Chrome stays open; closing the tab removes them.
- `upload_begin` and `upload_attach` check the target before anything reaches the page. A file chooser's input may be
  outside the document, as file-picker buttons often create one in script without adding it, but it must still be the
  chooser's own `<input type=file>` in its frame's current document, on a page that hasn't navigated since the chooser
  opened. A ref or selector input must still be in the page, so a re-rendered input is never used. A failed check is a
  refusal (`browser_upload_chooser_expired`, `browser_upload_target_not_found`, `browser_upload_target_invalid` or
  `browser_upload_target_changed`, with `rejectedBeforeAdmission` and `retrySafe`): nothing was attached, a chooser is
  used up, and a refused attach discards its staged bytes.
- Screenshots and the artifacts of `run_js` return descriptors of local downloads, never file bytes in receipts.

### Addresses, Chrome pages and PDFs

Tabs take any address Chrome navigates to: `chrome://` pages, `data:` and `blob:` URLs and PDFs, with no URL or origin
check of the client's own. Results name the page a tab shows by its address up to the first `?` or `#`, with `…` for
what follows (`https://www.youtube.com/watch?…`); `run_js` with `return location.href` reads the whole one. Waiting and
matching go by the whole address, and so does the list of tabs that the account's own settings show.

An address Chrome can't open answers `browser_navigation_failed` with Chrome's own word for it, such as
`net::ERR_NAME_NOT_RESOLVED`, and a script of `run_js` that throws answers `browser_script_failed` with what it threw and
the line it came from. Those words are in the result only: they can hold page data, so the client neither prints nor
reports them.

Chrome shows a PDF in its PDF viewer, whose frame sits in a shadow root that outlines can't
enter: `read_page` reads each viewer into the outline of the closest frame it read, under `- document "PDF viewer":`,
with refs of the viewer's frame, and waits up to 3 seconds for a viewer still loading. A read that shows a viewer has a
`note` on how to read and save the PDF; the document's text is in no outline. `export_page` with format `pdf` on a PDF
tab saves the PDF itself: Chrome downloads it again from the tab's address, and the export is that download, checked to
start with `%PDF-`; formats `text` and `html` are refused there (`pdf_tab_export_unavailable`).

### Port forwards

A port forward lets Chrome reach an application on the chat's worker through a loopback address on the browser's
machine, such as `http://localhost:3000`. Forwarded listeners bind only to `127.0.0.1` and `::1`. Once a poll answer
says the server relays it, forwarded connections use one live channel instead of an HTTP request per operation. Stop a
forward in Settings → Browser.

## Keeper mode

`otti-browser --config /absolute/private/browser-keeper.json`, with exactly that one option, starts a separately
supervised browser keeper instead of the personal client: an isolated Chromium with its own receipt ledger, served to
authenticated adapters over a private Unix socket. Its startup failures print only
`Browser keeper startup failed; check private configuration and exclusive ownership`, since its output may reach shared
logs: no paths, configuration or browser output. See [src/runtime/README.md](src/runtime/README.md).

## Development

From a checkout of the source with its dependencies installed, `bun packages/r5d-browser/src/main.ts start …` runs the
client as version `development`, with automatic updates off unless you pass `--auto-update`. The
[container image](container/README.md) can run such a client too.

## License

MIT License: [LICENSE](LICENSE). The license grants no rights to the Octomerge and Otti names or logos, which are trademarks.
