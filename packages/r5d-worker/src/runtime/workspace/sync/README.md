# The workspace sync engine (worker)

The engine is the account workspace's only synchronization. Each worker's
engine merges the files on its disk with the workspace's current snapshot
and publishes what it changed as the next snapshot. The worker advertises
the capability `workspaceSnapshots`.

The snapshots live in the workspace store of the server's storage, which
the engine reaches through the `account` scope of the relay, the worker's
channel to the server: `workspace.get`, `workspace.missing`,
`workspace.objects.get`, `workspace.objects.put` and `workspace.publish`.
Project history is separate: each checkout mirrors its branch through the
`history` scope (`authority.mirror`).

## Terms

- **Path**: workspace-relative, `/`-separated, NFC on macOS. The root is `""`.
- **Checkout root**: a directory a snapshot's `checkouts` lists
  (`projects/<slug>/<branch>`). Only a checkout root may be the empty tree.
- **Scope** of a path: the innermost checkout root containing it, else the
  workspace root (`""`). The large-content rule and settling are per scope.
- **Base**: the snapshot this worker last integrated (`baseSequence`), as a
  tree (`baseRoot`). `snapshotRoot` is the stored root of that sequence (the
  `have` of `workspace.missing`); `baseRoot` differs from it only where a path
  could not be applied in a cycle, or a checkout took no part in it (a reset,
  or [the first look](#after-a-start-the-first-look) hasn't come to it): there
  it keeps its older base entry.
- **Ours** (the disk tree): the files on this worker's disk, as a tree
  (`oursRoot`), built from the previous one plus the settled dirty paths.
- **Theirs**: the current snapshot `S`.
- **Stat cache**: path → size, mtime, ctime, inode, mode, id, verified. It
  plays the role of Git's index: for every path not dirty, the disk holds
  what the cache records, and that is ours. An entry recorded within 2 s of
  its file's change is unverified and hashed again the next time (for files
  of a folder made whole, the worker waits instead: Folders made whole).
- **No opinion**: a path this worker does not synchronize, or leaves to
  other workers. Ours keeps what it held there, the apply step never writes
  or deletes it, and a publication carries the snapshot's version: no
  deletion of it is ever published.
- **Path and file rules** (`checks.ts`): a synchronized path is valid UTF-8
  of at most 4,096 characters, without backslashes, control characters or
  empty, `.` or `..` components; only regular files up to the file limit (a
  larger one Git tracks is left to Git: Sizes) and symbolic links whose
  target is 1–4,096 bytes of UTF-8 without NUL are synchronized (FIFOs,
  sockets and devices are skipped). A path, file or link that breaks them,
  or one the worker cannot read, stops the worker (`unsafe_content`).
- **Large-content rule** (`checks.ts`): new content, files at paths the
  base does not hold that no checkout's index tracks, is published
  automatically only up to 5 MiB per scope at a time; more stops the worker
  (`large_diff`). Content moved within the workspace counts for nothing
  (Moved content).
- **Stop** (`sync_conflict`, `large_diff`, `unsafe_content`): while
  stopped, the worker neither publishes nor applies, and the stop's
  evidence names what to fix (Stops and remediation). A remediation
  resolves it: it fixes what the evidence names and confirms (`confirm`),
  which runs a cycle that may publish.
- **Authority**: the worker's workspace authority (`../authority.ts`,
  [`../README.md`](../README.md)). It installs, moves and removes the
  checkouts and runs their history steps; it reaches the engine through
  `options.workspaceSync`.

## Modules

| File | Holds |
| --- | --- |
| `format.ts` | The object format and its path and file rules, re-exported from the module the worker shares with the workspace store (`../workspace-objects.ts`) |
| `objects.ts` | `LocalObjectStore`: `<authority root>/workspace-sync/objects/`, the stored form storage uses, verified on read |
| `durable.ts` | Makes written files durable before the state naming them commits (fsync, `syncfs`, `F_FULLFSYNC`) |
| `folders.ts` | Folders the disk does not hold yet, made whole aside and renamed into place; the background flush of what they hold |
| `inherited.ts` | What a directory passes on to whatever is made in it: its group and access control entries |
| `folder-thread.ts` | A thread of `folders.ts`: makes directories, files and links, clones folders, flushes |
| `tree.ts` | Tree reads, path lookups, the edit builder (a tree + changes → new trees), diff walks |
| `ignore.ts` | Git's ignore rules, ported from Git 2.43's `dir.c` and `wildmatch.c`, on bytes |
| `ignore-changes.ts` | The files a `.gitignore` change newly excludes under the synchronized rules (below) |
| `scope.ts` | `Inclusion`: whether a path is synchronized (platform entries, a checkout's `.git`, gitfiles, submodules, ignore rules, tracked paths), with per-directory and per-index caches |
| `walk.ts` | Walks a subtree, yielding included entries with their stat data in Git's order, and path problems |
| `looks.ts` | What a failed look at the disk says: nothing is there, or nothing at all |
| `inotify.ts` | Linux's inotify through `bun:ffi`: one descriptor, its watches, and the reader thread that drains it |
| `windows-watch.ts` | Windows' `ReadDirectoryChangesExW` through `bun:ffi`: a recursive watch and the reader thread that drains it |
| `watcher.ts` | Change events: per-directory inotify watches on Linux (up to its watch limit, past which subtrees stay unwatched and are scanned), on macOS (FSEvents) and Windows one recursive watch of the workspace and one of the checkouts' Git directories, overflow and fallback |
| `dirty.ts` | Dirty paths and settling |
| `state.ts` | `state.sqlite`: `meta`, `stat`, `conflicts`, `stop`, `checkouts`, `pending` |
| `store-client.ts` | The workspace methods over the relay's `account` scope |
| `ours.ts` | Builds ours: hashes settled dirty files, rebuilds the trees above them |
| `checks.ts` | The path and file rules and the large-content measure, with evidence |
| `moves.ts` | Moved content: files of the base that left their paths (departures), remembered for a while, and the new files whose content they explain |
| `merge.ts` | The per-path three-way merge (`git merge-file -q --diff3` for text, written over a private copy of ours) |
| `removals.ts` | Scope changes a cycle carries into the snapshot after the merge: what a `.gitignore` change newly excludes, gitfiles, entries beneath new gitlinks |
| `case-collisions.ts` | Names that differ only in case on a case-insensitive file system: which one of each group this worker holds |
| `disk-rules.ts` | What Windows' file systems can't hold as the snapshot does: executable files, symbolic links, some names |
| `scanner.ts` | What a virus scanner on Windows refused or took away, told from a person's deletion |
| `leaving.ts` | Checkouts whose folder somebody moves or deletes here: until when they take no part, and which ones are written again |
| `missing.ts` | Files that are gone: until when nobody can say that somebody deleted them, and which ones went with a folder above them and are written again |
| `apply.ts` | Writes the merge result to disk under the safety rules |
| `arrived.ts` | What an apply that was cut short had already written, and the look at the disk that tells |
| `engine.ts` | `WorkspaceSync`: the cycle, its triggers, stops, hydration (a first copy), resets, carries, rechecks, status |

## How the worker uses it

- **Activation** (`personal/runtime.ts`). The registration answer and every
  poll answer carry `workspace: { sequence, inventoryRevision }`: the server
  announces it to every worker that advertises `workspaceSnapshots`, with
  `sequence` 0 for an account without a snapshot yet. The first one opens
  and starts the engine. Before it, the worker synchronizes nothing, and a
  request that needs the engine (preparing a checkout, `publish`, `sync`,
  `prepareBranch`, `publicationCheck`) is refused before anything changed,
  retryable (`workspace_sync_starting`). A failure to open is logged once per
  reason and tried again at a poll after 5 s, doubling to 5 minutes; it never
  keeps the worker from opening. `WorkspaceAuthority` reaches the engine
  through `options.workspaceSync`.
- **Triggers.** Settled dirty paths; the worker's own file writes
  (`fileWrite` reports them, taken at once); a shell or terminal run ending
  (with a working watcher, the paths waiting in its scope, its checkout or
  the root's own, are taken at once, and the subtrees of that scope the
  watcher leaves unwatched past its limit get a stat scan; without one, a
  stat scan of its checkout or the root); a poll answer whose sequence
  differs from the base or whose inventory revision changed; start
  ([the first look](#after-a-start-the-first-look)); reconnection (a scan of what the Linux watcher leaves
  unwatched: a working watcher missed nothing meanwhile; without one, a full
  stat scan); the scans that stand in for watching ([Watching](#watching)); a
  remediation's confirmation; the server's
  `sync` action. One cycle runs at a time; a trigger during one makes exactly
  one more. A cycle that fails is tried again after 1 s, doubling to 60 s
  while it keeps failing; an event starts one sooner.
- **History steps** run beside the cycles, never inside one
  (`requestHistory` in the runtime): after a cycle, each checkout whose Git
  data changed (index, `HEAD`, reflog) mirrors its history, so a local commit
  publishes at once; a changed inventory revision, a start or a
  reconnection mirrors every checkout, reads the inventory again and installs
  missing checkouts. A failed step is tried again after 30 s, doubling to
  10 minutes. The server moves the inventory revision after every history
  publication that moved a head, so a worker's own publication makes every
  worker, itself included, read its inventory again and look at every
  checkout's history. A checkout whose head did not move costs no storage
  request, and no Git process either: its `HEAD` and the branch's file (or
  `packed-refs`) say so (`checkoutFilesAt`). Git is asked wherever they don't.
  Two processes for each took 6.6 s of processor time for 235 checkouts on an
  M3 Mac, after each commit made anywhere in the account.
  - **By checkout.** A run goes over the checkouts by their own IDs
    (`WorkspaceIdentity.workbenchId`), never through the conversation that used
    each last: that one may have moved to another branch since.
  - **What a step goes by** (`mirrorInnerIdle`). A run reads the heads once and
    may take minutes to come to a checkout, which publishes by other ways
    meanwhile (a commit or Pull in the app, `sync`). So the run's heads only
    say where nothing moved; for anything else the step reads the branch's
    head as storage holds it now, in the checkout's queue, where it is never
    older than what this checkout last published or adopted.
  - **What moves the branch.** A head that builds on the unmoved local one
    is adopted by any step. One that leaves out commits the checkout has
    (the branch was amended, rebased or reset elsewhere) is adopted only by
    a run, or by the `sync` of a conversation's move, while the server still
    holds the head read for it. Where both sides moved and the server's head
    holds the local commits already, with others on top, it is adopted too:
    this worker published them and never learned it (a lost answer, a crash,
    a laptop put to sleep), and publishing them again would take the later
    ones off the branch. A shallow copy may not reach back to the local
    commits: the branch is deepened until it can be told (`connectHistory`),
    and past about 1,600 commits the step publishes nothing
    (`mirror_ancestry_unknown`) and its next try goes on from there, unless
    all that is left is older than the local commits. Everything else that
    moved here is published, the user's own rewinds included.
  - **It says so.** The branch's reflog gets the reason (`worker: the server
    has newer commits of this branch`, or `worker: the branch was rewritten
    elsewhere, without some of the commits it had here`), and the log a line
    with both commits.
  - An adoption that could not finish (a merge under way, staged changes in
    its way, a restart) is finished only where the index moved already;
    otherwise the next step decides again on what the server holds by then.
- **Installation** of a checkout the snapshot lists happens around the files
  the engine wrote: never a checkout of the branch head's files
  (`installLinkedWorktree`), but with the empty directory of each submodule
  it does not initialize, as `git checkout` makes them (else Git counts the
  submodule as deleted). A checkout whose directory the engine has not
  delivered from the snapshot yet (`delivered`) is never installed: its Git
  data would be published as ordinary files. Preparing it for a request runs
  a cycle first and, if the directory is still not there, refuses before
  anything changed, retryable (`checkout_not_in_snapshot`); a stopped engine
  runs no cycle and delivers nothing. A checkout without its `.git`, its
  folder written again, is connected with its worktree registration again
  (`reconnectCheckouts`), so commits not sent yet and the index are as they
  were; without a registration it is installed anew. Where all of the folder
  was written again, the registration gets a new name: a copy that somebody moved
  away names the old one, and a commit made there would move the branch. Moved
  back over the new folder, it gets its registration's name back. Where only the
  `.git` was gone the name stays, since submodules in the folder have it, too. An
  installed checkout the snapshot does not
  list, whose branch is not known yet (the inventory not read), takes no part
  until it is: a renamed checkout is moved, never removed. Once a checkout is
  installed (its Git directory known), the next cycle scans it: what its
  index tracks is synchronized from then on (the runtime starts that cycle
  after each installation).
- **A checkout's folder that goes from the disk** (`leaving.ts`). Which branches
  there are is the server's to say: a branch is deleted there, and its checkout
  then goes on every worker. Whoever deletes or moves such a folder on one
  computer deletes nothing for the others. The checkout takes no part (masked)
  until that is over, and then this worker holds none there: its rows, its base
  and its ours go, and the snapshot's files are delivered as to a new worker.
  - It begins with the `.git`. Windows takes a folder to another drive file by
    file, `.git` among the first. So an installed checkout without it takes no
    part, and files that are missing there are no deletions (`wentWithCheckout`,
    `ours.ts`). Nor could the worker tell what the index tracks and what
    `info/exclude` keeps here. Where only the `.git` is gone, Git is set up again
    after a minute (`isWhole`), not into a folder that somebody begins to move.
  - It is over once nothing was at its place for 3 s and nothing else in the
    workspace went meanwhile, or all files are back.
    With its own `.git` back and no other file for a minute, the missing ones
    are written again. A repository of its own there (`git init`) means that
    somebody began something new, and what is gone is deleted. A folder that
    lost only some of its files, since somebody gave the move up, waits until no
    more goes for an hour. Then only what is missing leaves the base and ours,
    and is written again; the rest merges as ever. Whoever deletes the rest of
    it doesn't wait for that.
  - Until then a project's new name waits, too: the checkout moves afterwards.
    One where only `.git` has been missing for a minute moves at once, and the
    move sets Git up again.
    `sync` names the checkouts it left out for this, and what is about one of
    them is refused (`checkout_leaving`): a publication, a carry, a history step.
    One from which nothing went for two minutes is reported as a problem of its
    branch (`stillLeaving`), since somebody has to finish that.
  - One that is at its branch's new place already isn't gone: a cycle moved it
    and was ended before it saved that, or somebody moved it, so the next one
    only records the move. Something at that place is no sign of it, since an
    editor or a build makes a folder with the project's new name as well. The
    checkout's `.git` has to be there, with something of its files, or all of
    them where Git isn't set up (`hasMoved`): once the move is recorded, whatever
    isn't there counts as deleted for everyone. Without that sign the checkout is
    gone from the old place, and of what it had, all that isn't at the new one
    either (`goneBut`; `mv old/* new/` leaves the hidden files). Where most of
    what is there was moved there or is as it was, a file that differs is an
    edit. Else it has no base, and a difference is a conflict: a tool makes a
    `package-lock.json` of its own in an empty folder.
    Until then Git isn't set up at the old place (`isWhole`), or both places
    would have one, and at the new one only when the engine knows what became of
    the folder (`movesWithoutGit`).
    Nor does anybody move the copy away that an earlier release left of a
    branch ([below](#a-checkout-that-cant-move-yet)), though it has no `.git`.
  - `rm -rf` comes to `.git` at any time. What it deleted before that is
    published, and comes back with the folder: the worker remembers each
    deletion in a checkout for an hour, and for five minutes once something was
    made or edited there since. (Not less: a dev server goes on writing in a
    folder that goes.) So what somebody deleted or renamed on purpose right
    before comes back too, but only where nothing is left of the file or folder
    at the checkout's top, since those go one after the other. An ignored folder
    that was synchronized for a moment, its `.gitignore` gone before it, leaves
    the snapshot again.
  - For the checkout's own `.gitignore` that would be too late: passed on, its
    deletion brings the other workers' ignored folders to light, and they stop
    for all that new content. So a checkout without its `.gitignore` takes no
    part until nothing in it changed for ten seconds, two minutes at most
    (`mayHaveBegun`), unless somebody asks for a synchronization or for a branch
    with its changes.
  - What isn't synchronized is only in that folder: ignored files, and what
    changed in the last second. Whoever puts the old folder back over the new
    one writes older versions over what others changed since. No worker can tell
    that from an edit; the log advises against it.
  - A folder renamed by case only (`Main` for `main`), on a disk that ignores
    case, gets its name back (`respell`), unless another branch has that name.
- **Files that are gone, and the folders above them** (`missing.ts`). Whoever
  deletes a note deletes it on every worker. Whoever deletes or moves this
  worker's folder, its workspace, or one of the folders at the workspace's top
  (`memory`, `plans`, `project-instructions`, `projects`, `skills`) means this
  computer, and nothing is deleted for the others. The two look alike at first:
  `rm` takes the files one after the other, in the order that the disk lists
  them, and `.gitignore` or `AGENTS.md` can go minutes before the folder does.
  And a deletion that was published can't be taken back by a worker whose own
  state goes next. So a file that is gone is only *missing* at first: ours keeps
  it, nothing of it is published, and the apply leaves its place alone. What
  somebody makes or edits meanwhile goes out at once.
  - It was deleted once nothing else went for 5 s and the folders are the ones
    they were: the workspace's own, those at its top, and for a file beside
    branches its project's. That goes for many files at once as well, a whole
    skill or all plans, as long as the folder at the top is there.
  - It waits longer while folders shrink, since then somebody still deletes or
    moves something: 30 s at most for a file in a folder at the top, and 2 minutes
    for any other, or for as long as ten entries fewer are there every 5 s. Explorer
    moves about fifty files a second to another drive, and a workspace can have ten
    thousand notes and plans. Not every system reports what happens in folders that
    aren't synchronized, such as `node_modules`, so their entries are counted
    (`countFolders`, 10,000 folders at most): once when a file is missing, and again
    when its wait is over. A worker that misses nothing counts nothing; each cycle
    only looks whether the folders at the top are the same.
  - The workspace's own `.gitignore`, or two files at its top, wait for a minute:
    who moves the whole folder moves these first, and a large file can be next. What
    the rules keep out on the other workers would go to everyone meanwhile.
  - Where one of these folders is gone, all that is missing went with it, wherever
    it was. Nothing is written into a folder that somebody still deletes. So 3 s
    after the last file went, and once nothing shrinks any more, the files leave
    the base and ours, and the snapshot's version arrives like a new file. What
    somebody had written here and wasn't published yet comes back as it was.
  - A folder is told by its inode and its time of birth (`identityOf`), since ext4
    gives a new folder the inode of the one deleted right before: the next
    command makes `memory/<session>` again, and what is missing in a new `memory`
    wasn't deleted one by one. Somebody can delete one that came back just now once
    more, before the save has it: so the worker notes which folder it makes for the
    files (`made`), and another one there at the save went again (`learn`). The state
    keeps which ones there were (`meta.missingFiles`), so one that was deleted while
    the worker was off comes back at its start. Where a file system says something
    else each time, only a folder's absence counts.
  - A project's folder went where it is gone, or where one of its checkouts is
    leaving (`leaving.ts`): a program that still runs in it makes it again.
  - Some tools delete all files first and the folders last (`del /s`, then
    `rmdir /s`). A folder at the top without a file looks like somebody who deleted
    all plans, and then it was that. But it went where more goes (`emptied`):
    somebody deletes a checkout, too, or many files in two of these folders. And on
    Windows, where `rmdir /s` leaves a folder with a file that a program has open:
    ten files or more of it are gone, and all that are left are in use.
  - What was published as deleted in the hour before goes back to the others at once
    (`takeMissingBack`), where nobody made something else there since: all of it if
    the workspace's folder went or two at its top, else what was in the folder that
    went. Not what was only moved elsewhere. This worker's own state may go next, so
    that doesn't wait until the files are written here again.
  - It doesn't wait at all where somebody meant just that file: it lies elsewhere
    in the workspace now (the same inode, size and time), something else is in its
    place, or a remediation confirms what the disk holds. A `sync` waits for it,
    15 s at most, so that its answer has the deletion.
  - In a checkout, files wait only where its folder itself seems to go: a whole
    folder at its top is gone, or two entries there. Where nobody could say more
    than that somebody may have begun to delete it, they wait for a second, in
    which a deletion that goes on shows: a file at its top, a whole folder further
    down, twenty files at once. What Git took away (`git rm`, `git stash`, another
    branch) doesn't wait: its index listed that until then (`leftIndex`). Nor does
    a file whose folder is still there. Those are asked about once more right
    before they are published (`doubted`). What was renamed isn't: it lies elsewhere,
    and with that question it would wait until nobody remembers that it was
    renamed, two minutes (`ARRIVED_MS`).
  - The rules of a missing `.gitignore` hold until it counts as deleted, outside
    the checkouts also where the worker starts again meanwhile (`rulesOfMissing`).
    Else what it keeps out would go to everyone, and the scan that follows would
    read everything in the middle of a deletion.
- **The worker's own state gone with its folder** (`hasOwnState`). Without the
  database and the objects nobody can tell a deletion from a folder that went,
  and nothing could be brought back. So every cycle asks first whether the open
  database is still the file at its path, the objects are there and the authority's
  root has its binding (`installation.json`), and a publication once more before it
  uploads and before it is sent. If not, the engine stands still, says so once, and
  every new command is refused (`worker_folder_gone`). Most often the worker takes
  no work at all then, since its keeper's files are gone, too, and reports that as
  the reason, so its chats pause and say it. It doesn't begin anew in what is left
  of the folder: the next start of the worker does, as a new one. It goes on where
  somebody moves the folder back. (On a Mac, SQLite answers nothing any more once
  the file is deleted. On Windows an open file can't be deleted, so the databases
  are still there, also at the next start, which deletes them first:
  `clearDeletedRoot`, [`../deleted-root.ts`](../deleted-root.ts). And the objects
  stay where one of them was written meanwhile, which is why the binding counts.
  It goes right after the workspace's folder, though, when the engine has just
  begun to give back what it had published as deleted before (`takeMissingBack`):
  so it counts once it was gone for two seconds, `ROOT_GONE_MS`.)
  Where only the workspace's folder is gone, it is made again
  (`makeRootAgain`), once the rest of the worker's folder doesn't shrink, too,
  and the watcher begins anew in it.
- **A folder with something else in its place** (`displaced`, `ours.ts`), one of
  checkouts or one at the workspace's top. Whoever moves `projects/shop` or
  `memory` to a larger drive leaves a link
  there: a junction on Windows, an alias, which is a file, on a Mac. The worker
  can't write the folder again, so it stops and names it (`unsafe_file`,
  `MOVED_FOLDER_REMEDY`), a checkout's own or any above it. Once the link is
  gone, the folder comes back as above. The same for a file or a link that
  somebody made where a new branch's folder goes (`placesTaken`, `engine.ts`):
  the merge finds a conflict, but this worker's version would delete the branch's
  files everywhere. A folder *inside* a checkout is Git's business: its files are
  deleted, and the link is a new entry.

## Scope differences

What a worker synchronizes (`Inclusion`, `scope.ts`) differs from worker to
worker: each repository's `info/exclude` is its own, an index not read yet
(a checkout whose files arrived before it was installed) tracks nothing, a
case-insensitive file system matches ignore rules without regard to case,
and indexes lag behind each other. Such differences never delete,
overwrite or give away anything:

- a path this worker does not synchronize is no opinion: ours holds there
  what the base does, so no deletion of it is ever published because it is
  excluded;
- nor is what this worker took in there before and has not published yet
  (`withoutLeftOut`). A stop keeps such changes back, for hours maybe, and
  meanwhile a private file is left out on purpose: in `info/exclude`, in a
  `.gitignore`, by taking it from the index. It leaves the disk tree then and
  stays on the disk. Whatever brings a path back into scope starts a scan
  there (a change of its rules or of the index, rules that can be read
  again), which takes it in like a new one;
- the apply step never writes or deletes such a path (a directory is passed
  over whole); it keeps its older base and ours, and the publication carries
  the snapshot's version there;
- so when it comes into scope later (the index loads), the merge sees the
  snapshot's version as an addition and writes it.

Content leaves the snapshot only when a worker that synchronizes it deletes
it, or for the scope changes below.

## Names that differ only in case (`case-collisions.ts`)

On a case-sensitive file system, one directory can hold `Foo` and `foo`;
on a case-insensitive one (APFS, ext4's casefold) they are one name. The
runtime probes the state directory's file system (`caseInsensitive`); there
the engine decides, each cycle, for each directory of the snapshot and of
its disk tree whose entries' names fold alike (NFD and lower case, as those
file systems compare them), which one it holds:

- **One name is materialized:** the one the disk holds (as its directory
  lists it), else the one the disk tree held, else the first in byte
  order, with that name's own content; a directory with only its own
  subtree.
- **The others are no opinion** (`caseShadowed`): never written, deleted
  or published by this worker, subtrees included; ours and the apply step
  pass them over, and the publication carries the snapshot's versions.
  No stop: other workers made a valid pair. `r5dctl workspace status`
  lists each group (`caseCollisions`: directory, names, the name held).
- **The held name deleted elsewhere:** the cycle that applies the deletion
  deletes the file (or the directory it empties) and starts another cycle,
  which writes the next name. Never both in one cycle: writing `Foo`
  while `foo` is there would replace the same file.
- **A case-only rename here** publishes as a rename of that name only: a
  dirty path exists only as its directories spell it (another spelling is
  gone, and the disk's spelling is read instead, also for an event that
  names the path as written), and the other spellings the disk tree holds
  of a dirty path's names, of the file or of a directory, are read again:
  macOS names a renamed path only as the disk spells it now. That holds
  where the new spelling is no name the snapshot holds.
- **A rename onto a name the snapshot holds** (another worker's file, a
  shadowed name here) makes the disk's spelling the held name and the old
  one no opinion. Two files claim one name: an add/add conflict, never an
  overwrite, and the old name's deletion is never published. Its evidence
  marks the path (`caseCollision`: the group's paths and the name this
  worker held before the rename, the one to give its file back) with the
  case-rename rule (a text file holds conflict markers, another keeps this
  worker's version), so a remediation restores the held name instead of
  merging the two files. Renaming back makes the other name no opinion
  again: the confirmation publishes nothing of it. The stop's save keeps
  the renamed-from name's version this worker held as its base, so the
  rename back merges as before the rename (an edit here publishes, another
  worker's edit arrives), never as an addition against no base. Every
  later stop keeps that version too, whatever its kind, until one
  resolves: a name no opinion here that the base holds and the disk tree
  did not.
- **A directory renamed onto a directory the snapshot holds** would merge
  the two silently, each one's files copied into the other. It stops before
  the merge, as a conflict at the directory with the same evidence (the
  directory group): nothing is merged, written or published, and the save
  keeps the base as it was, so the rename back (the remediation) confirms
  with nothing to publish. A directory renamed onto another worker's file,
  or a file onto its directory, meets it in the merge (a file/directory
  conflict, with the evidence). A project's folder that has the letters the
  server has for all its branches here is no such rename: they are merged one
  by one, and one that still has its record at the old name waits.
- **A stop that comes before the merge is saved** (unsafe content or a
  large diff in the rename's own cycle, or the directory rename's stop
  itself) leaves the cycle's case-only renames unrecorded (`caseRenames`):
  the base and the disk tree keep both names of each rename as they were
  before the cycle, and no stat row of them is written, so the next cycle
  sees the rename again. Recorded as done, a rename onto another worker's
  name would make its conflict at the next confirmation look like any
  other (no case evidence, no list entry, no kept base), so deleting the
  renamed file would publish the deletion of the other worker's file; the
  directory rename's stop, confirmed again with nothing changed, would
  merge the two directories; and a plain case-only rename would leave its
  old name no opinion, both names in the snapshot.
- **The renamed file or directory deleted during that stop:** both are
  restored. At the confirmation, where the directory holds no name of the
  group (`caseRestores`, from the stop's case collisions, below), the
  deletion is no opinion: nothing of it is published, and the other worker's
  file or directory stays everywhere. This worker gets its own back under
  the name it held, as the snapshot holds it: the group holds that name
  again (`caseShadows`'s `restore`), and neither the base nor the disk tree
  keeps a version of it, so it is written as an addition. Published, the
  deletion would delete the other worker's file everywhere. To delete its
  own, the user deletes it again once the stop resolved, as any deletion.
  The case rule's text says so. The stop keeps every one of its case
  collisions (meta `stopCaseCollisions`, with the stop's attempt; its
  evidence names 50 at most), and a confirmation that finds a conflicted
  file of a case-only rename gone from disk but missing from that list (this
  worker's disk tree holds it, the base the name it was renamed from) is
  refused rather than publishing its deletion. A confirmation that stops
  again, on any kind (unsafe content, a large diff), carries the list into
  its stop, and both act under a stop of any kind: the file may be deleted
  only after that. A stop that ends without a confirmation (its checkouts
  deleted, a reset) drops the list.
- **A name that becomes no opinion** (the held name moved to another name
  of its group) leaves the base and the disk tree at the start of the
  cycle (`dropShadowed`), its stat rows too: this worker holds no version
  of it, so nothing of it is published, its deletion least of all, and
  once it is held again it is written as an addition. Not a checkout that
  waits there to get its project's new name: it takes no part anyway, and what
  both sides change meanwhile is told by the version that stays there.
- **A name the disk spells otherwise** than the snapshot, for an entry this
  worker does not synchronize (`Logs/` holding only ignored files, the
  snapshot's `logs/readme.txt`): writing there would go into the other
  spelling's entry, so that path is no opinion too, listed with the
  groups, and written once the disk no longer holds the other spelling.
- **A carry** (`prepareCarry`: a branch created from a directory here)
  takes the snapshot's version of the names this worker leaves to others,
  as a publication does, so the new branch holds both names of a pair.

A Mac whose engine wrote both names of a pair into one file (a release
before this rule) needs its checkout reset: its disk tree holds both names.

On ext4's casefold, `rename(2)` between two spellings of one name does
nothing (they are one link); APFS renames it.

## What Windows' disk can't hold (`disk-rules.ts`)

On Windows the engine does what Git for Windows does, so that `git status` in
a checkout is clean there too. The rules are the engine's (`DiskRules`), which
a caller may set, so they can be tried on any system.

- **Executable files.** Windows keeps no such mark, so what the disk says is
  no opinion: a file keeps the mode this worker's disk tree has for it, else
  the snapshot's, else the one of the file that was renamed to it, else its
  checkout's index's, else it is an ordinary file (`unseenModes`). A rename
  without Git (a folder in Explorer, `mv`) keeps a file's identity on disk,
  size and modification time, by which the stat cache knows it (`movedMode`),
  also when its deletion under the old path was synchronized before. A copy is
  a new, ordinary file. The mode changes from here only where a checkout's index
  changes it (`git add --chmod=+x`, a checkout of another commit): each cycle
  compares the executable files and links of every index with those it listed
  the last time (`indexModeChanges`, `meta.indexModes`) and takes the files
  whose mode moved, also when nothing else of them changed. One that the
  cycle could not settle is compared again the next time. A history step of
  the worker's own also moves the index, to a commit made elsewhere, and says
  nothing of the files here: the snapshot brings their modes, as it brings
  their content. What such a step makes of modes is recorded before it runs
  (`noteModeStep`, `meta.indexModeSteps`) and counts as known wherever the
  index has it: every mode that a step since the last saved cycle gave a file,
  since a cycle may look between two steps. A record goes once an index was
  looked at after its last step ended. The index of a checkout installed anew,
  which lies in another Git folder, counts as known whole.
- **Symbolic links** are small text files that hold their target
  (`core.symlinks=false`). A file where the disk tree has a link is that link,
  with what it holds as the target, as long as that can be one: one line that
  the link rules take. Anything else someone wrote there is an ordinary file,
  until it holds the text of the link in the checkout's index again (`git
  checkout -- <file>`).
  A real link made on Windows is published with `/`, and one that names a
  place on this computer, as a junction always does, stays local.
- **Names it can't hold**: `< > : " | ? *`, a dot or a space at the end, and
  the names of devices with any extension (`nul`, `con.txt`). They are no
  opinion with everything beneath them, as a shadowed name is
  (`caseShadowed`), and `r5dctl workspace status` lists them (`unheldNames`).
  Windows takes some of them without an error and stores something else
  (`a:b` becomes a stream of the file `a`), so they are never tried. The walk
  passes over an entry of such a name that is there all the same: `echo x >
  nul` in Git Bash makes one, which most programs on Windows can't open. The
  file tools refuse such a name before they write (`refuseUnheldFile`). A
  branch or project of such a name has no checkout there: the authority
  refuses it before anything is registered (`unheldCheckout`), and one whose
  project is renamed to such a name stays as it is, unsynchronized. Neither
  has a branch whose commit holds such a name, since Git takes no index with
  it (`refuseUnheldNames`): its files are there without a checkout. A checkout
  whose branch gets such a commit later is taken away from Git and keeps its
  files (`uninstallLinked`); one that stayed at its older commit would publish
  the next commit made in it over the newer ones. It is installed again once
  the branch's head has no such name.
- **Files and folders other programs keep to themselves** (`keptForNow`). One
  that can't be read keeps what ours had, a folder with everything beneath it,
  and so does a folder whose ignore rules can't be read, or a checkout's index;
  one that can't be written, replaced or deleted is left as it is and carries
  the snapshot's version (`ApplySkip`, `held`). None of them holds the rest
  up, or stops the worker, as a folder it may not read would. Every cycle tries
  them again, and one starts for them 2 s later, doubling to a minute while
  some stay so (`waitForHeld`); status names them (`heldFiles`). In a reset,
  which writes a directory anew, the base has none of such a file: it is
  brought later, and never counts as deleted here. A branch isn't made from a
  checkout with such a file, since nobody knows what is in it. An apply step
  waits up to two seconds for programs to let go, but never again for a file
  that was held the last time. A replacement goes through
  `FILE_RENAME_FLAG_POSIX_SEMANTICS` where an ordinary rename is refused, which
  replaces a file that its program opened for others to delete, as Node.js and
  most editors do.
- **Files a virus scanner refuses** (`scanner.ts`). It refuses to have a file
  read, copied or renamed that it takes for a virus, and takes it away, soon or
  long after, when it learnt more. (Microsoft Defender refuses within
  milliseconds and takes the file away after about 15 seconds.) That must not
  look like a person's deletion:
  - It judges by content, so the engine keeps which *contents* it refused. No
    other file with one is written meanwhile. A refused content is tried again
    after ten minutes, then after an hour, six hours and a day, since each try
    is a warning on that computer's screen, and at once when a person asks for
    a synchronization (`sync` with `asked`).
  - A new content is opened once before it gets its place: a scanner judges a
    file when it is closed, and says so to whoever opens it next, a few
    milliseconds later. So an earlier version stays when it refuses the new
    one. That goes on for sixteen files beside each other, ahead of their turn
    (`makeAhead`, `apply.ts`): one after the other, Microsoft Defender lets 190
    files a second through instead of 1,080. In
    [folders made whole](#folders-made-whole-foldersts) that shows otherwise.
  - A file that is gone, while its folder is there, is looked into: its content
    is written once more, aside. If the scanner refuses or takes that copy too,
    it took the file; if the copy stays, somebody deleted it, and that is
    remembered for ten minutes. A copy that some other program keeps to itself
    says nothing, and the file waits. After 1,000 contents of which the last
    200 were left alone, the rest counts as deleted: somebody cleared a folder.
  - A file that some program *here* changed into one the scanner refuses is
    blocked at first, and waits as if a program had it open (`blocked`). Gone
    after that, while its folder is there, it was taken, although the content it
    had before is harmless. The snapshot's version comes back with the next
    cycle. Only a cycle that meets the file while it is refused knows that: a
    worker that is busy or doesn't run in those seconds takes it for deleted.
  - What it took or refused is in neither the base nor the disk tree
    (`leaveRefused`), so nothing of it is published, and the snapshot's version
    arrives as new once it may. A carry has the file, as the snapshot does.
    Where something is at its path again, somebody put it there, and it counts
    as a change of the version that was refused. The state keeps these files
    (`meta.refusedFiles`), for the next start; status names them with the held
    ones.
- **Folders other programs use** (a terminal, an editor) can't be moved. A
  renamed project's checkout waits where it is, out of synchronization, and
  the new directory is not delivered beside it (`waitingCheckouts`); it is
  tried again within a minute. A deleted branch's files go at once, and its
  empty folder once the program leaves.

## Scope changes (`removals.ts`)

After the merge, before the large-content rule and the apply step, a cycle
carries three changes of scope into what it publishes. Their files stay on
every disk (one kind of gitfile excepted).

**Ignore rules: newly ignored files stop synchronizing.**

- **Who removes.** Only the worker whose publication changes a
  `.gitignore` removes, in that same publication. Once storage accepts it,
  the worker drops the files the change newly excludes from its base, its
  disk tree and its stat cache, in the transaction that records the
  acceptance (`pendingRemovals` names them meanwhile). The files stay on
  its disk.
- **A cycle that publishes nothing** (a stop, a carry's hold, a refusal)
  leaves those files' base and disk-tree entries as they were. While the
  rule stands, the next cycle removes them again. An abandoned rule brings
  the snapshot's version in as an update, never as this worker's deletion
  or revert. A `.gitignore` left as it was (changed meanwhile) publishes
  as the snapshot holds it, and its removals wait with it.
- **Judged by synchronized rules only:** the trees' `.gitignore` files,
  case-sensitive, with no `info/exclude` and no index (`ignore-changes.ts`).
  Every worker therefore judges alike.
- **Exceptions.** A file the publisher's index tracks stays synchronized,
  as Git keeps tracking it. So does a file in a checkout whose index the
  publisher has not read, since an index that is not read counts as
  tracking.
- **Only a rule change removes.** A path that arrives already excluded
  stays as it is, with no opinion from workers that exclude it. Workers
  that integrate the change remove nothing themselves.
- **Receivers.** A rule change and its removals arrive in one snapshot.
  A receiver tells such a removal from a deletion by the same test on its
  base and the snapshot:
  - A file its index tracks becomes an `ignored_tracked` conflict that keeps
    its file and stops the worker for review. Confirming synchronizes the
    file again; deleting it or taking it from the index first lets it go.
  - Any other such file leaves its base and disk tree, and stays on disk.
  - So does a new file that the change excludes and the receiver has not
    published yet: a rule that arrives while a stop keeps it back means it
    too.
  - Every other removal is a deletion, as always.
- **Removals are idempotent.** Two workers making the same change publish
  the same result.
- **A reverted rule** brings every kept copy back as an addition; differing
  copies merge as additions on both sides.
- **Stops.** Adding a rule on a stopped worker and confirming resolves a
  `large_diff` or `workspace_too_large` stop the ignored content caused.
  The publication then leaves that content out.
- Known limits:
  - A rule change made in a checkout whose Git metadata is not installed
    yet removes nothing there. Those files stay in the snapshot as they
    were.
  - A receiver whose index of the checkout is not read accepts the removal
    and keeps its copy. If its index turns out to track the file, the file
    is published again once the index loads.
  - A receiver judges a removal by its base against the snapshot. Suppose a
    rule was taken out and put back while it was behind, and the file
    stayed in the snapshot meanwhile (the publisher's index tracked it).
    Its base and the snapshot then hold the same `.gitignore`, so the later
    removal reads as a deletion, also where this worker's index tracks the
    file: no `ignored_tracked` guard. Git still holds such a file, and an
    edited copy is a conflict, as for any deletion.

**Gitfiles.** A file or link named `.git`, in any case, anywhere inside a
checkout below its root is a submodule's or a worktree's Git data: a
`gitdir:` pointer at this worker's own paths. It is never synchronized.
- A checkout's own `.git`, at its root, is never synchronized either. A
  `.git` *directory* below the root, a cloned repository's, stays content.
- One the snapshot or the disk tree holds (published by an earlier release)
  is dropped. A full sweep runs once per worker, and after that only where
  the snapshot changed.
- A worker deletes its own copy of such a gitfile when all three hold: it
  is a regular file the stat cache recorded, it is unchanged since, and it
  points at no Git directory this worker has: outside this checkout's own
  Git directories, at a path with no `HEAD` here (another worker's). A
  gitfile pointing at a Git directory here is a working one
  (`--separate-git-dir`, another repository's worktree, a submodule with
  its own Git directory) and stays, wherever it points.
- A checkout installed later, whose own Git directories were unknown
  before, has its gitfiles looked at once it is installed.

**Gitlinks.** A submodule's path (a gitlink in the checkout's index) is
excluded whole, its `.git` included.
- When a gitlink is new in this worker's index (`git submodule add`, a
  history step bringing one, an installation), the cycle drops whatever the
  snapshot or its disk tree holds beneath it. The files stay on disk.
- The gitlinks known per checkout are kept in `state.sqlite` (`gitlinks`).
  The first cycle of a release that knows this treats every gitlink as new.
- A submodule's directory is kept when the apply step empties it, as
  `git checkout` makes it.

## Sizes

The engine follows the shared constant `WORKSPACE_LIMITS.fileBytes`, 128 MiB:
the file limit.

**Every synchronized file may be up to the file limit**, and travels with
bounded memory however many change at once:
- At 1 MiB and above (`STREAM_BYTES`), content is never held whole: a file
  is hashed and deflated as it is read, into the local object store
  (`putBlobHandle`), at deflate level 2. Never level 1: its quick strategy
  grows incompressible data by 5.5%, so a file at the limit would pass
  storage's stored-object bound (`storedObjectBytes`, zlib's worst case).
  At level 2, 128 MiB of random bytes stay within 41 KB of their size
  (2.7 s; level 6 takes 3.4 s), and text deflates 4.5 times as fast as at
  level 6 (measured on a Linux x64 server).
- Uploads read the stored form in 1 MiB slices from its file, verified first
  as a stream. Downloads write a large object's ranges to a temporary file,
  verified as a stream before the store keeps it.
- The apply step streams the blob into its temporary file. A racily
  recorded file is hashed as a stream.

**Text files over 32 MiB that both sides changed are not merged line by
line** (`LINE_MERGE_MAX_BYTES`): a `too_large` conflict keeps this worker's
version. `git merge-file` holds about 12 times a version's size in memory.
Measured on a Linux x64 server (Git 2.43), for scattered edits, a rewrite of
every second line, and moved blocks:

| Size | Time | Peak memory |
| --- | --- | --- |
| 32 MiB | 0.8 s, 1.2 s, 7.3 s | 0.4–0.5 GB |
| 64 MiB | 1.7 s, 2.8 s, 15 s | 0.7–1 GB |
| 128 MiB | 3.8 s, 7.1 s, 63 s | 1.5–2 GB |

**An untracked file over the file limit** stops the worker
(`unsafe_content`, the file rule).

**Files each worker has from its own Git** (`oversized.ts`,
`gitProvidedStep`) are never synchronized and stop nothing:
- tracked files over the limit: a blob over it in the index, or a Git LFS
  pointer to content over it where the attributes name the `lfs` filter;
- on a worker whose Git does not run Git LFS, the tracked Git LFS pointers
  at paths whose `filter` attribute is `lfs` (below).

Finding them takes Git 2.42: the index listing (`listIndex`) is `git
ls-files --format=%(objectmode) %(objectsize) …`, and `%(objectsize)` is
Git 2.42's. A worker with an older `/usr/bin/git` still synchronizes, but
handles none of these files; it warns when it starts, and its status names
it (`status().sync.gitTooOld`: `{ version, minimum }`, null otherwise;
`../git-version.ts`).

They are no opinion: ours keeps what it held, the apply step never writes
or deletes them, and they are never published or uploaded. A file that
grows past the limit therefore stops synchronizing (the snapshot keeps its
last version); one that shrinks back under it synchronizes again as a
modification. A directory the snapshot no longer holds is kept while it
holds one (the apply step removes only emptied directories).

Each worker keeps them following its own index, at start, after an
installation or a reset, and 5 s after a checkout's Git data changed (a
history step, a commit). Per checkout, `state.sqlite` (meta `gitProvided`,
with the Git directory that wrote it) records for each file the index blob
this worker wrote there or found there unchanged (Git said the file matches
the index, `git diff-files`, with the stat taken before Git compares and
unchanged after), with the file's size, mtime, ctime and inode then (an
in-place edit that restores the mtime, `touch -r` or `rsync -t --inplace`,
still changes the ctime).
The engine writes or deletes such a file only to carry out the authority's
own history step, which moves the index alone (`git read-tree -i -m`, then
the branch). Before the index moves, the authority has the engine record the
files' index blobs with the step's two commits (`historyStepStarting`, meta
`historyPending`, durable); after the branch moved, the engine takes what
the step added, changed or deleted of them (`historyStepDone`, `git
diff-tree`; meta `historyChanges` until carried out). Right before, the
records are brought up to date: a file the user's own Git wrote back since
its record (`git checkout -- <path>`) that Git now says matches the index
(`git diff-files`) gets a current record, so the step's new version replaces
it as `git pull` would. The engine's own run comes only 5 s after the index
changed; without this, the step would leave such a file at its old version,
which `git commit -a` would commit over the step's change. A run that was
going meanwhile keeps such a record (it saves only the records it changed).
A crash in between is carried out too: a step that starts again after a
crash keeps what its first start recorded (the index may already be at
`to`), and the authority's recovery where the branch already moved says the
step is done. Only what reached the index is carried out (it holds `to`'s
version of the path): where the branch had not moved and the user committed
since, a crash before the index moved left it as it was, so nothing of the
step is, and a path staged otherwise since is the user's. A Git failure in
either is logged, and the files then stay as they are. The user's own Git
writes and deletes working files itself, so nothing else it does to the
index (`git rm --cached`, `git reset -- <path>`, `git add`, a commit) makes
the engine write or delete one:
- Missing on disk: written from the index (`git checkout -- <path>`) where
  this worker never had it, or where a history step added or changed it
  (as `git pull` writes over a deleted file). A file the user or an agent
  deleted otherwise stays deleted (`git status` shows it, `git commit -a`
  records it), also after the deletion was staged and unstaged: the record
  of a path the index stops listing is kept (1,000 per checkout at most,
  the oldest dropped first).
- Present and unchanged since its record while the index names another
  blob: written from the index where a history step changed it and the
  record names the blob the index held before the step (the copy was
  clean), as `git pull` writes it. Otherwise left alone: a copy changed
  since is the user's, and so is one whose index entry the user's own Git
  changed. Right before Git writes them, each file is checked again (still
  missing, or still as its record saw it), as the deletion does, and again
  after its Git LFS download, which can take 10 minutes: a file the user
  wrote meanwhile stays theirs, as `git pull` leaves a local change.
- No longer listed by the index: deleted where a history step deleted it
  and the copy was clean (as `git pull` deletes it), its emptied
  directories too. Any other removal (`git rm --cached`, also committed)
  keeps the copy as a local file nobody synchronizes (no opinion, listed in
  status as `localFiles`), never a stop; so does a copy changed since and
  over the limit, and one changed under the limit is an ordinary new file.
  Once the user commits such a removal, other workers' history steps
  delete their clean copies, as `git pull` would. Until the step ran, a
  recorded file is no opinion over the limit, so a history step's deletion
  never stops the worker.
- A write Git did not finish: while Git writes, the files are marked (meta
  `gitWriting`). A run cut off (the checkout's deadline, a SIGTERM to the
  worker, whose exit hook ends the private Git's group) leaves a file as Git
  had got: truncated, or missing where Git LFS smudged it. Each marked file
  the index still lists is then judged by what it holds, never by when it
  changed: missing, or a strict prefix of the version Git writes there, is
  Git's leftover and is written again; holding that version, Git finished
  it, and it is recorded as written; as its record saw it, Git never got to
  it; anything else is the user's, judged as any file. That version is the
  Git LFS object for Git LFS content (its pointer where it did not
  download), else the blob, and where Git converts the file on checkout (an
  `eol` attribute or setting, `ident`, `working-tree-encoding`, a smudge
  filter) exactly what checkout writes: a file that differs from the raw
  blob is compared again with what `git checkout-index` writes into a
  temporary directory beside the state. At a deadline the engine is still
  running, so it narrows the mark right then to the files Git did not finish
  (and logs it only where there is something to say); after a crash, the
  next run reads the marked files once. Without the mark, a truncated file
  would count as the user's change, not even listed as local, and `git
  commit -a` would commit it; a mark left on every file of the batch would
  write over a user's edit of a file Git had finished.
- An installation or a reset (a new Git directory) forgets the records and
  the waiting history changes; so does the removal of the checkout, which
  drops the mark of an unfinished write and the Git LFS retries too (an
  installation keeps the mark: what Git left is still its write). A move
  carries them along.

The step runs the private Git (no global or system configuration, no global
attributes file): only this worker's own Git LFS configuration is passed on
to it (`lfsSetup`), so another smudge filter of the user's global
configuration (git-crypt, say) and global `eol`/`autocrlf` settings are not
applied, and such a file over the limit lands in its clean form. A pointer
test of an index blob of a pointer's size is made once per blob id
(`PointerCache`). `r5dctl workspace status` lists the files over the limit
per checkout (`oversized`), with those missing on this worker.

An inspection of a checkout on the worker (`inspectGit`: its status or diff,
through `snapshotTree` with `snapshotEngine`) builds the checkout's tree from this
engine's knowledge (`knownBlob`): a file's blob id from the stat cache
where its stat is unchanged (SHA-1 repositories), a file over the limit's
index blob from its record while the file is as the record saw it. Every
other file is hashed as a stream, up to the file limit each and the
workspace's bytes in all, instead of whole reads (32 MiB a file, 128 MiB in
all: `snapshotTree` without the engine, for a legacy workbench). A file over
the limit its Git did not write as it is now refuses the inspection
(`too_large`).

**Git LFS pointers** (`keptLfsPointer`):
- Any valid Git LFS pointer at a path whose `filter` attribute is `lfs`
  (`git check-attr`) is no opinion on every worker: never published as the
  file's content (the snapshot keeps the real content a worker with Git LFS
  published), and the apply step never writes over it. Where Git LFS runs,
  that is a file whose download was skipped.
- Whether this worker's Git runs Git LFS is detected (`lfsSetup`): `git-lfs`
  on its PATH and a `filter.lfs.*` filter in the user's own Git
  configuration (`git lfs install`). Where it does, real content at lfs
  paths synchronizes as any file (its clean filter keeps Git consistent).
  `git-lfs` is looked for on the worker process's own PATH: a git-lfs
  outside it (a Homebrew one the user's shell finds, say) makes the worker
  one without Git LFS.
- Where it does, the files from its own Git that are Git LFS content (over
  the file limit) come from the repository's Git LFS server, through
  `git-lfs` in the private Git, with the credentials that Git finds: the
  repository's own configuration only (a credential helper, `lfs.url`,
  `http.<url>.extraHeader`). The private Git's HOME is `/dev/null`
  (files.ts), so nothing a checkout holds counts as a home directory's (a
  `.netrc`, `.config/git/ignore`). The account's GitHub token is not among
  them: it reaches the worker only within a Pull, Push or import action. Its
  content is downloaded before any file changes (`git lfs fetch --include`
  of those paths, at most 10 minutes): `git checkout` unlinks every file of
  its batch before Git LFS writes it, so a download inside it that fails or
  runs long would leave the files missing, and a deadline in it would leave
  `index.lock` behind. The checkout then smudges from the local store.
  Content that did not download gets its new version's pointer, recorded
  like any file Git wrote: `git status` is clean, nothing a `git commit -a`
  could revert, the version it replaces stays in the local Git LFS store,
  and status lists the pointer. Its download is tried again (30 s, doubling
  to 10 minutes, four times at most) unless it would fail the same way: Git
  LFS refused this worker's credentials or found none (401, 403, a proxy's
  407), the repository is not there (404), or GitHub refused the repository
  (over its data quota or LFS budget, disabled). An object the server lacks
  ("Object does not exist") is tried again: a commit reaches the other
  workers through storage, its Git LFS objects the server only with its
  worker's push, so it may not be uploaded yet. Git LFS prints a server's
  own message without its status, so these are told apart by their text; one
  not recognized is tried again, at most four times. Then nothing runs again
  until a history step brings another version. The log line quotes Git LFS's
  own message. The retries are kept in `state.sqlite` (meta `lfsRetries`,
  with when each is due): a restart runs those due at once and waits for the
  others. The content comes from origin, the project's remote, where the
  checkout has one (`git lfs fetch origin`): the branch may track a remote
  of the user's (a fork), whose Git LFS server may lack it; `lfs.url` still
  overrides it, as in Git LFS. `git lfs pull` in the checkout (an agent's
  shell has the account's GitHub credentials) brings the content, which the
  step then records. Without the download first and the pointer, `git
  checkout` fails where the download fails (seen with git-lfs 3.5.1 and a
  server needing basic auth): a failed smudge deletes the file it replaces
  and writes nothing, so the file goes missing (`git commit -a` would commit
  its deletion), and the download runs again every 5 to 7 s, also with
  nothing else happening (the failed checkout takes and drops the index
  lock, an event in the checkout's Git directory).
- A private Git process ended at its deadline (or for too much output) ends
  with everything it started: it runs in its own process group, which gets
  SIGTERM, on which Git removes its lock files, then SIGKILL after 10 s
  (files.ts). SIGKILL to Git alone would leave `index.lock` behind, and an
  orphaned Git LFS filter holding its pipes for minutes, holding up every
  checkout's step.
- Where it does not, the worker never receives content at an lfs path: the
  apply step leaves every lfs path alone, also in a checkout delivered
  before its Git is installed (its attributes then come from the attribute
  files of the tree it is written from, asked of `git check-attr` in a
  scratch repository, matching as the checkout's file system does) and in a
  reset's rewrite (with the repository's `info/attributes` too). In an
  installed checkout whose `.gitattributes` the result changes, the result's
  lfs paths count beside those of the attributes on disk (a rule and the
  first file it covers can arrive in one snapshot: `git lfs track`, then the
  first file). Its own Git provides them: the pointers its index lists are
  files from its own Git (above), written when missing and rewritten when a
  new version arrives through history while the copy is unchanged since its
  record. Git LFS content over the file limit gets its pointer there too, as
  that worker's Git writes it.
- `r5dctl workspace status` lists the pointers per checkout (`lfsPointers`,
  Git LFS content over the file limit that holds its pointer too), with the
  remedy: install git-lfs on that worker, then `git lfs pull`; where its
  Git runs Git LFS (`gitLfs`), `git lfs pull`.
- The one case given up: text shaped like a pointer that a repository
  tracks on purpose without Git LFS. The attribute condition excludes it,
  so it synchronizes as any file.
- Verdicts are cached: whether a blob is a pointer by its id, the `filter`
  attribute per path until a `.gitattributes` file or the repository's
  `info/attributes` changes (never for an index-only event such as `git
  status`: attributes do not come from the index), or, without a working
  watcher, a full scan runs (nothing else says they changed). A kept pointer
  records no stat row, so it is read again (it is at most 200 bytes)
  whenever it is looked at.
- Cost on a worker without Git LFS: where no `.gitattributes` of a checkout
  (in the disk tree, the snapshot or the result; memoized by tree and blob
  id) nor its repository's `info/attributes` names the lfs filter, none of
  its paths is an lfs path and Git is never asked (a tree or a repository
  that cannot be read counts as naming it). Where one does, the files an
  apply writes or deletes there are resolved before it in one `git
  check-attr --stdin` per checkout (the apply asks each path in turn).
- A `git check-attr` that fails (its Git directory gone for a moment, a
  malformed repository configuration) leaves the path's attribute unknown:
  it is asked again next time, and until then a path an lfs pattern of the
  checkout's own attributes could match counts as an lfs path, so no
  opinion. Taken as not lfs, a kept pointer (or every lfs path on a worker
  without Git LFS) would come into scope for that cycle and conflict with
  the real content, and a remediation keeping this worker's version would
  publish the pointer over it. Any other path is not an lfs path, so a
  failure that persists holds back only what an lfs pattern names.
  - Which paths could match is judged by `git check-attr` in a scratch
    repository, as the checkout's Git would judge them: its `.gitattributes`
    files as the disk tree has them, and its repository's `info/attributes`
    from the common directory (where Git reads it for a linked worktree) as
    the scratch repository's own, so it overrides every `.gitattributes` as
    in Git. Both are read whenever either names the lfs filter, since a
    macro defined in one may be used in the other.
  - Patterns match as on the checkout's file system: where it folds case,
    with `core.ignorecase`, any spelling of `.gitattributes` read, and a
    directory's file also found under the spelling a path asks by.
  - Every path counts where that cannot be judged: no disk tree of the
    checkout yet (a first cycle), a repository that cannot be read, or a
    scratch check that fails too.
  - A checkout installed without its Git directory (its `.git` file missing:
    no Git to ask) is judged the same way, with its delivery judgement (the
    tree an apply writes from) beside it and the reason in status; no
    repository is known then, so its `info/attributes` is not read. Answered
    `false`, a kept pointer read again before the apply would come into
    scope and stop the cycle as a conflict.
  - Whatever the scratch says, a path this worker knows as an lfs path
    otherwise stays one while it fails: its Git LFS pointers (the kept ones,
    and on a worker without Git LFS those its index lists at an lfs path),
    the pointers its Git wrote (their records, which outlive a restart), and
    a pointer on its disk where the snapshot it last merged holds a file
    that is no pointer (publishing it would put the pointer in that
    content's place; this also holds after a restart with neither of the
    others). The scratch cannot see a `.gitattributes` only the index holds
    (the user deleted it from the disk alone; Git falls back to the
    index's): judged by the disk alone, the kept pointer would come into
    scope and stop the cycle as a conflict with the real content. A
    `gitProvidedStep` meanwhile judges its index's pointers the same way, so
    it keeps them and their records.
  - An apply judges all the paths it writes or deletes there with one
    scratch check, held for that apply only (the per-path asks cost three
    Git processes each), never cached. A reset's rewrite never asks: its
    lfs paths come from the tree it writes (above).
  - Neither reads a `core.attributesFile`: the private Git passes
    `core.attributesFile=/dev/null` (files.ts).
  - It is logged once per checkout, with Git's own reason and what to do,
    and `r5dctl workspace status` shows it as a problem that needs action
    (`lfsAttributesUnknown`): what it holds back (each path by its latest
    judgement, the list afresh after one of all of them; "all files" where
    every path counts), until "works again" is logged once
    `git check-attr` answers there again. A checkout no longer installed
    is forgotten.
  - While it fails, it is tried again on a bounded backoff (10 s after the
    failure, the wait doubling to 2 min), not only with the next change in
    the checkout (else a fixed cause would stay unnoticed until a held file
    changed). Once it answers, the problem leaves status and what it
    held back is judged again: a stat scan of the checkout reads its kept
    pointers again (they record no stat row), and the next cycle's apply
    asks again for what it left alone. A problem whose timer ended gets
    another at its next failure; without a Git directory the try asks the
    host whether it is back (then a cycle reads the checkouts again), and
    a try that ends after the engine halted says nothing.

**The workspace as a whole** may hold 200,000 files and 10 GiB of file
content: storage refuses a publication past either with
`workspace_too_large` (measure `tree`; Stops, below). Storage also
refuses, with the same code and before admission, an upload past its room
for one worker's uploads waiting for a publication (10 GiB on its disk,
measure `uploads`), and a directory of more than 205,000 entries (measure
`directory`). Every capacity refusal is definite: an upload's, like a
publication's, stops the worker (`unsafe_content`) with evidence carrying
storage's measurements (`storageDetail`; storage's own words where this
release's schema does not know the measure), and is never repeated by
itself.

**A directory of more than 205,000 entries**
(`WORKSPACE_LIMITS.directoryEntries`) is never written as a tree: no
snapshot can hold it, and no tree of it can be read back (`TreeDecoder`).
- On this worker's disk, the disk tree keeps what it held there and the
  stat cache too, so the directory's files are read again once it is back
  under the limit.
- A merge that would make one (each side under the limit, their union over
  it) changes nothing either.
- Either way the worker stops (`unsafe_content`), naming the directory as
  storage does: code `workspace_too_large`, measure `directory`, its path
  with a trailing slash, and `capacityMessage`'s sentence. The workspace
  root is named `./`, which `recheck_workspace` takes as the root.

## Settling

- A known path (in the stat cache, or tracked) is taken once it had no event
  for 500 ms.
- New content waits until its scope had no event of new content for 500 ms,
  then is measured as one burst. Events of known files do not count: a log or
  a database file written all the time must not hold every new file of its
  checkout back for good.
- The worker's own writes are taken at once.
- The watcher's events for the engine's own writes (the apply step) are no
  new content: for 10 s, an event for such a path is an echo while the path
  still holds what the engine wrote (its stat data, its absence, a
  directory), and settles as a known path. Once it holds anything else (a
  build regenerating files the engine just deleted), it is classified again
  like any change.
- A burst of unsettled new content over 5 MiB in one scope stops the worker
  before it settles (files over the file limit are left to the file rule).
  One check runs at a time. Sizes are
  kept per path and looked at again only once the path changed; a scope over
  the limit is measured again alone with the cycles, against the base as it
  is then, before it stops anything. That measure leaves out the files whose
  content moved there from another path (Moved content, below).
- A program that writes each file under another name first and then renames
  it (`sed -i`) leaves a path where nothing is for each time it wrote one:
  a hundred thousand after a few passes over a large project. The burst check
  looks at such a path once, whatever the base is, and a cycle looks at many
  of them together (`isNothing` in `ours.ts`).
- A large-content stop, a burst's or a cycle's, outside a confirmation and
  on a worker that was not stopped, is reported only once its content stayed
  (`LARGE_CONTENT_RECHECK_MS`, 10 s). It is recorded at once, as any
  stop (with the cycle's save), and so is its due time (meta
  `largeContentRecheck`: its attempt and the time), which survives a
  restart; `reportStop` schedules its recheck instead of reporting it.
  - Every second (`LARGE_CONTENT_POLL_MS`) the recheck looks at the stop's
    named paths (`heldStill`): one gone, excluded or, for a file, tracked
    now is no longer held; one that cannot be judged is. Once none is
    held, or at the due time, the stop ends in one transaction with its
    meta, and the cycle that follows reads the named paths again (a
    directory group gets a scan) and takes every dirty path, settled or
    not, as a confirmation does: the stop's save may hold the disk tree as
    it was. It, or the burst check, measures by the same rule as ever.
  - The paths still held at that end are kept for 30 s
    (`LARGE_CONTENT_STAYED_MS`, `stayed`, set before the lock is released):
    a stop naming one of them, the same group or one within the other, is
    reported at once. Content that stays is thus reported after one
    recheck, and never stops the worker again and again; a stop naming
    only other content (a temporary file renamed to a path that is not
    ignored) waits for its own recheck.
  - `sync` waits for a stop's recheck (`recheckSettled`, 15 s at most in
    all, `SYNC_RECHECK_WAIT_MS`), also for one its own cycle made, without
    counting it as an attempt; past that it refuses with the stop, whose
    message names the due time.
  - A remediation's confirmation that stops again, or any stop that
    replaces another, is reported at once.
- Known limit (by design): a writer that pauses longer than the quiet
  period between files publishes in pieces, each measured on its own.

## Moved content (`moves.ts`)

A file moved or renamed within the workspace is new at its path, but its
content is not new: counted as new content, an 8.6 MiB `mv` of synchronized
screenshots would stop the worker for a remediation. The large-content rule,
in a cycle, a burst and a carry, therefore leaves out an unexplained file
whose blob departs from another path: a **departure**, a file of the base
that this worker's disk no longer holds where the base holds it.

- **One departure explains one arrival** of its blob: a move or a rename
  counts for nothing, a copy counts as new content (it adds its bytes to
  every worker's disk). A file both moved and copied counts once: the
  renamed file (the inode its old path's stat row names) pairs first, so the
  evidence names the copy. Tracked files count for nothing either way, but
  take part after the untracked ones, so a departure they are the move of
  explains no other file (`git mv a b`, then an untracked copy of `b`: the
  copy counts).
- **Where departures come from.** The two halves of a move can reach
  different cycles: the old path is a known path, which settles on its own
  quiet, the new one waits for its scope's quiet, and a shell run's end
  settles only its own scope (a move between a checkout and the workspace
  root settles one half first; so does a loop of `mv`s slower than the
  quiet). So a measure looks at
  - the measured diff: the base holds the blob at a path that ours and the
    result no longer hold it at (both halves in one cycle);
  - the dirty paths still waiting: a path whose file, or directory with its
    files, the base holds and the disk no longer has there, where the stat
    cache recorded the base's blob (the new half settled first: `cp` then
    `rm`, or the arrival's scope settled at a run's end);
  - the ledger: departures seen in the last 10 minutes
    (`DEPARTURE_WINDOW_MS`, from when each was last seen; at most 100,000),
    so a move whose old half was published first pairs too.
- **Claims.** An arrival that a departure explains claims it (its path).
  The claim holds while that path still holds the blob in the disk tree, so
  a retried or confirmed cycle pairs the same arrival again and a later copy
  cannot use the departure; a claim whose arrival is gone frees it, unless
  that arrival left as a departure of its own, which then stands for the
  content instead (moved twice, then copied: the copy counts). A
  departure whose path holds its blob again (moved back) explains nothing
  else, unless the file there is the arrival itself: its deletion was
  published, and its content came back. A
  claimed departure past the window is kept until its arrival is published
  (or gone): a long stop does not turn its arrival into new content.
- **The burst check** has read nothing yet, so it pairs from the disk: a
  rename keeps the file, so an unsettled new file whose inode, size and
  modification time are a departure's stat row's is moved there; otherwise
  a regular file whose size is a departure's is hashed and compared (`cp`
  then `rm`). Only a scope over the limit is looked at so.
- **A carry** pairs within its own diff (the source directory against the
  base): a move inside the directory is no new content there.
- A cycle that leaves moved content out where counting it would have put
  its scope over the limit logs it (`… hold content that left other paths
  (moved or renamed): not counted as new content`), and so does the burst
  check.
- Known limits:
  - The ledger is in memory: a restart between a move's halves forgets the
    old half, and the new one counts as new content.
  - A file changed while it moved (or after, before a cycle read it) is new
    content: its blob is another.
  - A departure is this worker's own: content another worker deleted does
    not explain a file that appears here.
  - The burst check only sees files the watcher names: a directory moved in
    whole is a directory event (0 bytes there), measured by the cycle.
  - A tracked arrival takes no departure among the dirty paths still
    waiting (only an untracked one looks there): when its old path settles
    later, that departure can explain one later untracked copy within the
    window.
  - A file moved away and back while its new path settles (`mv a b`, a
    pause, `cp b a`) counts as a move once `b` was published: the cycle
    that measured `b` saw `a` gone. Before `b` is published, a retry finds
    `a` back and counts `b`.

## The cycle

1. `workspace.get { ack: baseSequence }` → `S`. Storage keeps the base's
   snapshot as this worker's slot, and `S` until the next ack or publish.
   A base a restore of the server's database discarded is refused
   `base_restored`: the worker rebases onto the restored head first
   ([after a restore](#after-a-restore-of-the-servers-database)).
2. Fetch what `S` adds over the base (`workspace.missing`, `workspace.objects.get`),
   with the base's snapshot as `have` only while the answer's `slot` is the
   base's sequence; a refusal naming `have` (storage no longer stores it)
   walks the snapshot without it, one naming only `want` stands. Each object
   is stored as it arrives. A request storage refuses `busy` (its decode
   gate full, before admission: nothing changed) is sent again as it was
   after 2, 4 and 8 s (`whenNotBusy`; a halting engine ends the waits), a
   refused slice of an upload too: storage took it back, so it never counts
   as uploaded. Past that, or with
   no answer, the cycle is deferred (`lastError`) and tried again after
   1 s (5 s at first for `busy`), doubling to 60 s: never a stop. The dirty
   paths it took are marked again, and what it fetched stays (step 8), so
   the next attempt fetches only the rest.
3. Reconcile checkouts with `S.checkouts`: a checkout this worker holds whose
   branch `S` no longer lists is removed (the host hangs up its terminals,
   archives its workbench, moves the directory out and deletes it); a branch
   listed at another directory is moved; a checkout of `S` this worker does
   not hold gets no base there, so the merge writes its files. The parent
   directories a removal or move leaves empty go too, up to `projects/`
   (kept): a deleted project leaves no `projects/<slug>/`, a deleted
   `feature/x` no `projects/<slug>/feature/`; a directory holding anything
   stays. A removal or
   move that must wait for a process or a local Git operation masks that
   directory (it takes no part) and is tried again when the process or the
   operation ends; a move masks its new place, too
   ([below](#a-checkout-that-cant-move-yet)). Reset directories are masked
   too (`freeze`, `frozen`), and after a start the checkouts that weren't
   looked at yet (`notLookedAt`).
4. Build ours from the settled dirty paths and scans, and from the files that
   are missing, which leave it only once it is clear that somebody deleted them
   (`missing.ts`); a path or file rule
   stops the worker before anything is applied (saving ours, and the base
   with what step 3 did to it, with the stop). A tracked file over the file
   limit is no opinion instead (below). What can't be looked at never counts
   as gone, which would delete it on every worker: ours keeps what it has
   there. Such a path stops the worker (`unsafe_file`), unless the process
   only lacked something for a moment (too many open files, `looks.ts`): then
   the cycle ends and is tried again. The same holds for ignore rules that
   can't be read, a `.gitignore`'s or `info/exclude`'s, and until they can,
   what isn't tracked beneath them is no opinion: ours must not take in files
   they ignore, which would be published once the stop is resolved. Nobody
   looks at a path that this worker leaves out whatever is there.
5. Merge base, ours and theirs per path (`merge.ts`). On a worker's first
   copy (its cycles until one applied a snapshot), an existing file the base
   lacks that differs from the snapshot's is kept as a `first_copy`
   conflict, tracked or not: the checkout's index is this worker's own state
   and proves nothing about where the snapshot's version started. A line
   merge that fails, a text file over 32 MiB both sides changed, or a result
   past the file limit keeps ours as a conflict (`merge_failed`,
   `too_large`). The scope changes above adjust the result. Then the
   large-content rule on what the result would publish that the snapshot
   does not hold yet, leaving out the files whose content moved there from
   another path (Moved content, below).
6. Apply the result: atomic writes (a temporary file in
   `workspace-sync/staging/`, renamed into place; beside the target, named
   `.r5d-sync-<hex>` and never synchronized, on another file system), never
   through a symbolic link, never where this worker does not synchronize.
   Folders the disk does not hold at all come whole
   ([below](#folders-made-whole-foldersts)). A result that did not fit on
   the disk is not tried again until there is more room (`noRoom`). A
   path left alone (its disk no longer holds ours, an ancestor is not a real
   directory, or it is out of scope) keeps its older base and ours, and is
   published as the snapshot holds it. The state says what the apply is about
   to do before its first change ([below](#an-apply-that-was-cut-short-arrivedts)).
   A conflict writes its result (markers in text files, this worker's version
   of everything else), records the conflicts and the stop with the base in
   one transaction, reports it, and ends the cycle. What the apply wrote is
   made durable before the stat cache records it (below).
7. Publish when the result differs from `S`: upload what `S` lacks,
   `workspace.publish { expected: S.sequence, root }`, recorded in `pending`
   first. `sequence_moved` and `checkout_changed` go back to step 1, at most
   3 attempts. `pending` is cleared only by a definite refusal (storage
   refused before admitting it); a lost answer keeps it, and the next cycle
   repeats the publish exactly first (an accepted one answers its sequence).
   For an account whose live branches lack their checkout in the snapshot
   (branches that exist before the account's first snapshot, as in an
   account seeded with data), the server writes those checkouts itself, and
   while it does the relay refuses every `workspace.publish` and
   `workspace.get` (`workspace_checkouts_pending`, retryable): no worker
   publishes into a branch's directory before its checkout is there, and no
   worker takes a snapshot still being written. The relay's refusal is not
   storage's, so it is not definite: `pending` stays, the cycle fails and is
   tried again (1 s, doubling to 60 s; reported only once it persists,
   `TRANSIENT_PUBLICATION_CODES`), and once the checkouts are in place the
   repeated publish meets `sequence_moved`, which clears it. Never a stop.
   A branch directory that already holds files is adopted by the server: it
   makes the checkout beside the directory (`<directory>.adopting`), copies
   the directory's files into it and moves it into the directory's place.
   Only the server's own checkout there is ever removed: a directory of the
   user's of that name makes the adoption refuse, visibly, and stays. The
   relay refuses every `workspace.get` whose snapshot lists such a checkout
   (the same `workspace_checkouts_pending`), so no worker publishes on top
   of one while the adoption runs. A worker takes no part in a `.adopting`
   checkout all the same (`isAdoptingDirectory`): it never installs one,
   and one it took from an earlier release is discarded, as a deleted
   branch's checkout is, once the snapshot no longer lists it there. A
   branch the snapshot lists only there is still being written: a checkout
   of it this worker holds waits, never removed for it.
   The directory itself is never touched for a `.adopting` checkout, and a
   plain directory of that name is synchronized like any other.
   While a carry waits for the server (below), nothing is published.
8. Save base, disk tree, stat cache and checkouts in one transaction. Local
   objects nothing retains are deleted once enough were written, alone with
   the cycles, carries, resets and rechecks. What is retained: the base and
   its snapshot, the disk tree, a pending publication, recorded conflicts, what
   may come back with a folder that goes (`leaving.ts`, `missing.ts`),
   and the objects the local store already holds of the snapshot the last
   cycle read (one that failed midway, so its fetch is never thrown away).

## A checkout that can't move yet

The checkouts of a renamed project move with it. One waits while a process or
the worker's own Git work uses it, while another checkout that has to leave lies
at its new place (or above or beneath it), or while anything else does. The log
says once what it waits for, and when it has moved, and the workspace's status
lists it with that reason (`waitingCheckouts`). Until then both places are
masked:

- **The branch goes on in its old directory on this worker.** The engine holds
  no checkout at the new place (`delivered`), so a request for it goes to the
  old one (`relocateBench`). Nothing is written at the new place, and a
  publication leaves it as the snapshot has it.
- **Its folder can go meanwhile,** as any other (`leaving.ts`), but on Linux
  nobody watches a masked one. So each cycle looks at the checkouts that have to
  move, and once more at the `.git` right before the move: what somebody has
  begun to delete doesn't move. Where only `.git` has been missing for a minute,
  Git is set up again in the old directory (`isWhole`).
- **Somebody can move it by hand,** too, also while this worker is off. It has
  arrived once its `.git` is at the new place and nothing at the old one. Where a
  part of it is still at the old place, and no name is in both, the worker moves
  the rest: a Mac doesn't show the hidden files, so whoever moves what he sees
  leaves them behind, and Windows leaves a folder that a program uses.
- **Where a name is in both,** the branch waits until somebody clears that up. To
  go on beside a rest at the old place would publish it: its ignore rules went
  with the folder, and they had kept out a `.env`, or thousands of files of a
  `node_modules`. The log asks to take the new folder away only if it has nothing
  of the branch that the old one lacks (`isSpread`): otherwise its files there
  would go out as deleted.
- **A link or a file in the old folder's place** (`inTheWay`) is waited for. The
  worker writes the folder again at the new place once that is gone.
- **Nothing of it is synchronized, so its history isn't either** (`waits`): a
  commit that came or went without its files would read as undone where it
  arrives, and the next commit there would take it back. That goes for every
  checkout that the server has elsewhere (`elsewhere`), whatever keeps it. Nor
  does a conversation leave this worker then (`waitsFor`), since what it did last
  would stay behind.
- **Then it moves with everything in it.** The base moves along, so what
  changed on both sides meanwhile is merged as usual.
- **A worker can be ended in between,** after the move and before the cycle saved
  it. The host's own record names the place then. The next cycle takes it from
  there first (`followRecords`), also where the project has yet another name.
  Ended even before the host recorded the move, it left a note of where each
  checkout was about to go, saved before the first folder moves
  (`plannedMoves`), and the record follows by that. It also follows where the two
  differ in the letters' case only, on a disk that ignores it.
- **A place that another checkout leaves is free from the next cycle on,** when
  the state doesn't have that checkout there any more. Otherwise its removal
  would take what moved there.
- **Where checkouts wait for each other** (`knotOf`), as those of two projects
  that swapped their names, all of them move in one cycle, once nothing uses any
  of them: each to its new place as soon as nobody is in its way, and one aside
  where none can go (`projects/aside-…`, a place that no project has). Each step
  is saved before the next (`saveMoved`), so a worker that ends in between, or a
  step that fails, leaves nothing but checkouts that have to move.
- **A move takes only its own project's records along.** The project that has the
  old name by now has records for the same places, and its chats get no folder of
  the one that waits there (`delivered` and `staysAt` ask for the project).
- **Another project's folder in a checkout's place** (`strangersIn`), which
  somebody put there: its `.git` names the other one's repository. It never moves
  along, goes out as this one's, or is deleted with it. The checkout takes no part
  until its own folder is back, or in its new place: then only its record follows.
  A `.git` that somebody copied with other files says nothing: its own folder is in
  its place still, or some of the checkout's files are those that this worker read
  or wrote there (`isStillIn`). Nor does one that can't be read. After a move the
  worker writes a worktree's new place into its `gitdir` itself: `git worktree repair`
  also writes the `.git` of the repository's other worktrees, whoever's folder is there.
- **A folder that can't be moved** (read-only, somebody else's, a mount point) is
  a reason for its own checkout to wait, never for the others, and it is tried
  again from time to time.
- **A new place that is the same folder:** a project renamed by letter case only,
  through a third name this worker never saw or hadn't followed yet, on a disk
  that ignores case. The project's folder gets the new letters at once
  (`respellTo`), and with them the files that it holds beside its checkouts go on
  by the new name. Where a program on Windows keeps it from that, nothing in the
  folder goes on. Its checkouts follow together, once nothing uses any of them.
  Until then they wait, and so does a checkout that would move in beside them: the
  project would have two names on this disk. A new branch doesn't wait. The folder
  keeps the letters it has where the server has neither spelling any more. The log
  never asks to take the folder away.
- **Another project gets the name in other letters** while a checkout still waits
  in the old folder: its checkouts, new ones too, wait until that one has left.
- **Somebody gives a project's folder other letters by hand** on such a disk. It gets
  its own again (`respell`), at the look at any checkout in it, and right after a
  start before the workspace's own files are read: what it holds beside its checkouts
  would else go out by the wrong ones. Where that has happened (an earlier release),
  the base keeps those files at the place where the server has them (`moveIn`), so
  that they are published at their own again, and nobody's are deleted.
- **A new name that Windows can't hold** keeps the checkout where it is until the
  project gets another one.

Earlier releases wrote the branch's files at the new place all the same, and
held both directories. The one without Git is a copy. It stays on the disk, out
of synchronization, and a checkout that has to move to its place waits until
somebody takes the copy away. Nothing is published for that, and the workspace's
status names the copy, for what somebody wrote in it since. The next request for
the branch made such a release join the two, until it met a file that both have.
Where Git had gone over by then, the branch goes on at the new place: its record
follows (`moveDirectory`), and the old directory is the copy. Where two
directories still join, `.git` goes last. So one without it has nothing left to
move, also when a program on Windows held a file and stopped the move part way.

Somebody can also clear up otherwise: leave one of the two, at either place, or
swap them. The state has a base for each, and they differ in what others changed
since the rename. With the wrong one, those changes would go back for everyone.
So the base goes with the directory (`baseOfTheOneLeft`): where the two differ,
the content says which one a file is from, and one that was changed here goes
with the rest. The state notes that base before anything else happens. An old
directory that somebody only emptied counts as gone.

## Folders made whole (`folders.ts`)

A worker's first copy, a new branch's checkout and a reset write folders the
disk does not hold. Written like any other change, each file costs a look at
every directory above it, a temporary file, two looks at its place, a rename
and another look, for a content that is inflated again for every branch that
holds it: about 1.2 ms a file, 17 minutes for 843,000 files in 470 branches.

- **What comes whole:** the apply step's walk notes each folder that is not
  there and is a checkout, or holds none (`folders` in `apply.ts`), once
  they hold 64 files together. It asks nothing about the disk beneath it. A
  checkout that is an empty directory counts as not there: registering a
  branch makes its directory, often before its files come. The folder takes
  its place and its mode.
- **Aside:** `makeFolders` makes them in a directory of its own in
  `workspace-sync/staging/`. Nobody else writes there, so nothing is looked
  at twice and nothing can be overwritten.
- **Each content once:** the work goes by content, not by folder. A thread
  reads an object from the local store, inflates and verifies it, writes its
  first file and makes the others from it: as clones where the file system
  makes them (APFS, btrfs, XFS: they take no space of their own), else
  written from memory (Linux), or copied by the system (Windows, whose virus
  scanner reads what a program writes and knows a copy already). A content of
  16 MiB or more, or 1 MiB in its stored form, is streamed by the event loop,
  and the others are copied from that file.
- **Four threads** (`folder-thread.ts`) with synchronous calls; more were
  slower on every system. The event loop hands out 400 files at a time.
- **macOS clones whole folders:** a folder that is mostly what another one of
  the run is (a project's branches, `likenesses`) is cloned from it with one
  `clonefile`, then what differs is removed or made. That is three times as
  fast as cloning file by file. (Bun's `cpSync` does the same, but rewrites
  the targets of symbolic links.)
- **Into place:** one rename each, where still nothing is. Before the first,
  the state has the folders' names and the stat entries of their files, and
  they and the contents they name are durable (`recordFolders`): whatever a
  power failure leaves of a folder is then known to be the worker's own. A
  folder that something keeps from its place is written file by file like any
  other change, and the log says why: something in its place, a file that
  could not be made, another file system than the staging directory's, or a
  directory above it that passes on another group or other access control
  entries, which a rename would not (`inherited.ts`). A full disk ends the
  apply; a content the local store lost or holds damaged is fetched again and
  the next cycle makes everything.
- **On Windows** a link is a file that holds its target, here too. A content
  that a virus scanner refuses is left out with all its files, and the folders
  come without them. A thread hears of it when it opens the first file of each
  content, after it wrote all of a job: the scanner is through with most by
  then (0.8 ms a content, not 5.8 as right after writing each). A copy made at
  once still works, so copying doesn't tell. A folder can't be renamed while a
  program has one of its files open, as a virus scanner or the indexer does for
  a moment.
  The rename is tried again for a second, and for all folders together for half
  a minute at most; then the files are written one by one.
- **No second reading:** a stat entry is verified when any later change gives
  its file later timestamps. The worker waits 50 ms between the last write
  and the first rename for that (2 s in a first copy on a file system that
  keeps whole seconds), so that the next look compares stat data only. Where
  the file system's clock is ahead of the worker's (a network share), it
  doesn't wait, and the files are read once more.
- **The next look:** the watcher reports such a folder, or the directory made
  for several, and none of the files; what changed there before it watched
  shows only in a scan. A cycle looks at such folders until it has seen 20,000
  files (`inParts`), about a second, and the next cycle goes on, so that no
  other change waits for a first copy's 843,000.

Measured with a repository's own source files, 1,797 a branch (67 MB), 2 % of
them different in each branch: 20,000 to 40,000 files a second on a busy
8-core Linux server (ext4), 31,000 on an Intel iMac (APFS), 4,000 on a
Windows PC (NTFS, Microsoft Defender), where the way for single files writes
850, 840 and 435. A whole worker's first copy of 120,654 files, from its start
and with the download: 41 s instead of 201 on that server, 21 s instead of
205 on the iMac. The disk has it later: 43 s on the server, at once on the
iMac, whose clones hold no content of their own. 844,590 files (31 GiB) in
470 branches took the iMac 84 s without the download, and 1.3 GB of its disk.

## An apply that was cut short (`arrived.ts`)

The save at the end of a cycle records what it brought. A worker that is ended
before that, or whose system stops, has a part of the snapshot's files on its
disk and nothing about them in its state. Taken for changes made here, they
would conflict with what others made of them since, come back for everyone
where somebody deleted them, and go where somebody brought them back.

- **Noted before.** Right before the apply changes the disk, the state gets a
  row (meta `applying`): the disk tree it sets out from, what it leaves, the
  snapshot's tree, the conflicted paths, the folders the disk does not hold yet,
  and what the reconciliation did to the checkouts. Every save ends it. A cycle
  that changes nothing on this disk writes none, and a first copy has rows of its
  own. It costs a cycle one more fsync.
- **Looked at first.** Whatever reads the base (a cycle, a check, a carry, a
  reset) begins with `initialize`, which compares a row that is still there
  with the disk (`whatArrived`). So a stopped worker's check and its
  confirmation start from the same.
  - **Arrived** is a path that holds exactly what it was to get. The base takes
    the snapshot's entry there, the disk tree the result's. One function says
    so (`DiskEntries.holds`): only beneath real directories, spelled as the
    path is, the same kind, executable bit and content. The files of a whole
    folder came together, and the state had their stat entries before: they are
    not read, and one that was changed or deleted since had arrived, too.
  - **Changed alike on both sides:** the apply had nothing to do there, and only
    the base lacks it. It takes the snapshot's entry, too, where the disk still
    holds it.
  - **Everything else** is as it was before the apply, and the next cycle finds
    it like any change. An edit made since is an edit; it conflicts only where
    it changed the very lines that had arrived. A new file that had arrived on
    its own, not in a whole folder, conflicts after any edit: nobody can tell it
    from one that somebody made there. Nor can anybody tell whether a file that
    was deleted since had arrived: a changed one conflicts, a new one comes back.
  - **Checkouts:** one that was moved is held at its new place, and a new one as
    soon as a file of it is there. While others are missing (meta
    `incomplete`), it is not `delivered`: Git installed around a part of the
    files would call the rest deleted. The next cycle that applies a snapshot
    completes it.
  - Folders that the deletions emptied go, as the apply would have done next: a
    case-insensitive disk would keep `dir/` out while an empty `Dir/` is there.
- **Two kinds of files never count as arrived:**
  - The file of a conflict. Where it still holds what the apply wrote, this
    worker's version is put back, so the next cycle makes the conflict once and
    whole, and none if the other side took its change back.
  - A `.gitignore`, while the base still holds files that ignore rules took out
    of the snapshot in that cycle. With the new rules in the base, the next one
    would read their removal as a deletion ([Scope
    changes](#scope-changes-removalsts)).
- **After another boot** a file can be there in part: empty, cut off, or with
  zeros. Its content says so, and its ctime, which is older than the system's
  start, where an edit made since is newer. It is written again from the result,
  whose objects are durable before the row is. A file as it was before the
  apply did not arrive. Whatever nobody can tell stays as it is. A checkout
  directory that was removed or moved can be back, too: then the next cycle does
  that again. The disk's own spelling says which: where only the letters' case
  changed, on a disk that ignores it, the folder answers to both names.
- **A row that is of no use** (one of its objects is lost, or an older release
  synchronized in between) goes with a line in the log, and the files count as
  changed here. A full disk only puts it off.

## Stops and remediation

- A stop (`sync_conflict`, `large_diff`, `unsafe_content`) is kept in
  `state.sqlite` and survives restarts. It is reported to the server
  (through the engine's `report` option); a report that fails is sent again
  after 5 s, doubling to 5 minutes, until the server answers it. A
  large-content stop is reported only once its content stayed (Settling).
  While stopped, no cycle publishes or applies; a cycle only reads the
  snapshot, and a problem whose checkout the snapshot no longer lists is
  dropped (the stop ends when none is left). Not a conflict in a branch that
  only got another name elsewhere: its file holds conflict markers, so it stays
  one, in the old folder, and the confirmation moves that. Any other problem is
  found again where the folder goes. Storage's `workspace_too_large`
  (the account's workspace would pass its file count or its bytes of file
  content, a tree its entries, or this worker's uploads their room), for an
  upload or a publication, stops the worker as `unsafe_content`. Its
  evidence carries storage's measurements as storage sent them (the
  refusal's `storageDetail`: measure, unit, value, limit), the shared
  `capacityMessage` sentence for them, and the biggest contributors:
  directories, expanded while one entry of a directory holds most of it, and
  for bytes the largest files, each with its files, bytes and share. A
  `sync` the stop refuses carries the same `storageDetail` in the action's
  result, which the relay hands to the server's caller
  (`PersonalRelayError.storageDetail`), so the server words it with its
  remedy. Like every capacity refusal it is taken as definite, also where
  storage answers it without `rejectedBeforeAdmission`: nothing was
  admitted.
- A start asks for a full scan, and so do lost events and a change of the
  root's `.gitignore`. While the worker is stopped no cycle takes it, so with
  a working watcher it is made once, by the next cycle that finds the stop
  (`lookOnce`): what it finds waits with the paths the watcher marks, for the
  confirmation to take. Else every recheck after a restart, such as an
  update's, would scan the whole workspace: 20 seconds to minutes for a
  million files, where the server waits a minute for its answer.
- `recheck` (`recheck_workspace`) runs the rules read-only and copies each
  conflict's base and theirs into
  `artifacts/<session>/conflicts/<path>.base` and `.theirs`, which are never
  synchronized. The paths it is asked about may be the evidence's directory
  groups as recorded, with their trailing slash (`build/`), and `./` for the
  workspace root. It reads what a confirmation's cycle would: with a working
  watcher, the paths marked since the last cycle (`DirtyPaths.peekAll`:
  looked at, not taken), the subtrees the watcher leaves unwatched and the
  checkouts the snapshot newly lists; the whole workspace without a watcher,
  or once events were lost (`fullScan`). Its answer says which (`scan`). Then
  it takes the cycle's own steps (`mergeInScope`: the merge and the scope
  changes), so it says what the confirmation does: a file that a new ignore
  rule excludes is not counted, refused or listed. It also answers what the
  workspace would hold with the publication (`publication`: the snapshot's
  totals plus what the merge changes in them, files and links, bytes by path,
  as storage counts them for the account's limits), which paths the
  confirmation would publish (`changes { total, paths }`: all counted, the
  first 50 listed, each with the status `publishedChanges` gives it) and the
  stop's storage measurements (`blocked.storageDetail`), which the server
  checks against the account's limits. A named directory's `files` are those
  this worker still synchronizes after the publication; where that is none,
  `ignoredWithin` says that ignore rules leave out what is in it.
- `confirm` (a remediation's publish) refuses while a conflicted text file
  still holds a conflict block as Git writes one (a `<<<<<<<` line with any
  label, later `=======`, later `>>>>>>>`; a lone marker-like line is no
  conflict); otherwise it runs a cycle that, when
  the confirmation says so, may carry the large content its stop's evidence
  names (its groups; their scopes when the evidence omitted some), and
  nothing else. A cycle that publishes ends the stop.
- What a confirmation publishes: each attempt of its cycle compares the tree
  it is about to publish with the snapshot it is based on and answers, for
  the last one (the publication storage took), `publishedChanges { total,
  changes, ignoreFiles }`: each file or link the publication adds, modifies,
  deletes, or `excluded` (taken out of the synchronized workspace but still
  on disk: this worker's ignore rule took it out), whichever tool changed
  the disk; the first 200 listed, every `.gitignore` among them (50 at
  most), all counted. That is this worker's own contribution: what other
  workers published is in the snapshot already, and paths the publication
  leaves as the snapshot holds them (masked directories, names left to other
  workers, paths left alone) are no change. A comparison that fails answers
  nothing rather than failing the confirmation.

## Worker actions and reports

Before the engine opens (Activation), each action below that needs it
refuses before anything changed, retryable: `workspace_sync_starting`.

- `sync` → `{ sequence }`: a cycle now that takes every dirty path, settled
  or not (a file that kept changing while it was read is tried once more),
  and the base's sequence after it; a cycle that fails refuses with its
  reason. `sync { atLeast }` answers once the base is at least that sequence
  (three cycles at most, then `workspace_behind`). While
  [the first look](#after-a-start-the-first-look) lasts, the `sync` of a
  conversation waits until its own checkout was looked at, which is next then,
  and one for the whole workspace until all were. A stopped worker refuses
  definitely (a large-content stop waiting for its recheck is waited for
  first, Settling), and a worker paused for an incident refuses `remediation_paused`.
  Files that are missing are waited for, 15 s at most, until it is clear whether
  somebody deleted them (`missing.ts`).
  After the cycle comes the history step of the conversation's own checkout,
  as a run does it, on heads read for it (`movedConversationHistory`): the
  conversation moves to another worker, which must have its branch as it left
  it, amended or reset too, before it commits there. A step that cannot run
  (another branch checked out by hand) is logged and doesn't refuse the
  `sync`.
- `publish` (a conversation's, or the server's workspace sync with its
  receipt id) runs the same cycle and answers `unchanged: false` only when a
  cycle it waited for published, a pending publication whose earlier answer
  was lost included: `r5dctl workspace sync` reports `no_change` for a sync
  that sent nothing (its edits went out with an earlier cycle, or there were
  none). A remediation's publish (its confirmation) also answers
  `publishedChanges` (above).
- `prepareBranch { sourceDirectory, carry }` → `{ head, tree? }`: the source
  checkout's history published (`authority.mirror`); with `carry`, the tree
  of its directory as the disk holds it now, under the path and file rules
  and with the large-content rule on what the base does not hold (a refusal
  is definite, with its evidence), its objects uploaded as this worker's
  uploads. A publication consumes a worker's uploads, so until a snapshot
  holds a tree carried from that source as a new checkout (the server's
  `workspace.createDirectory` used it; the source's own checkout, or another
  this worker holds, with the same tree is none), the server releases the
  hold (`releaseCarry { sourceDirectory }`: it gave up the creation), or 2
  minutes passed since the source's first `prepareBranch` (a server
  preparing again never extends it), the worker publishes nothing (its
  cycles still integrate snapshots, and keep their own changes for later).
  `sync` waits for that at most 30 s, then refuses `carry_pending`
  (transient, naming the hold), well within the HTTP edge's 100 s.
- `workerState.snapshot.workspace`: `{ baseSequence, hydrated, stopped }`,
  and for `r5dctl workspace status` what stopped it (code, message, since,
  incident), the newest sequence the worker knows of,
  the dirty paths waiting, the last publication, the watcher's state, the
  last cycle's failure, and a Git older than the worker supports
  (`gitTooOld`, Sizes). `hydrated` is true once a cycle applied a snapshot
  (with conflicts too).

## Resets

A start with `--initial-sync reset` freezes every checkout before the first
cycle, so that nothing of a checkout is sent before its reset. A destructive
reset (`r5dctl workspace reset`, and each of that start's) freezes the
checkout directory (once no cycle runs),
deletes it whole, writes it again from the current snapshot
(`restoreDirectory`, which the freeze does not keep out: the reset writes
the files itself, before the checkout is installed again), installs the
checkout around it and thaws it; the checkout's stat entries and conflicts
are cleared. Its log names the files written and those left alone (out of
this worker's scope). Before it deletes anything, `resetLosses` reads the
frozen directory as a cycle would and compares it with the snapshot, so that
the reset's receipt says what it lost: changes no cycle published yet, and
what this worker never synchronizes there. An interrupted reset stays frozen
(`reset_unfinished`) until it is finished, so what it deleted is never
published as deleted; the attempt that finishes it has nothing left to
compare, and its receipt says nothing of the losses.
Hydration recovery (a retained reset) does the same, restoring the files
before its block clears. Neither runs for a checkout whose directory the
current snapshot does not list (the server has not written the branch's
checkout yet): it is refused before anything changed
(`checkout_not_in_snapshot`). Neither needs the directory delivered first:
each writes the files from the snapshot itself, so it also runs while this
worker's first copy is still running and for a directory an unfinished reset
keeps frozen. A checkout kept for no conversation (every checkout on
workspace snapshots) reaches storage through the history scope; a reset at
start runs before the runtime's first inventory read, which the history
scope then waits for (the session scope would refuse such a checkout,
`personal_storage_session_scope`).

Neither a cycle nor a confirmation waits for a checkout's queue in the
authority: a removal or move the cycle meets for a busy queue is deferred
until the queue drains. A publication with a receipt holds its checkout's
queue while it runs a cycle, so the checkout's history step runs under it,
never queued behind it.

The authority's queues guard against re-entrancy (`serialKey`): each task
carries the queue keys it holds (`AsyncLocalStorage`). A step that waits
for a queue its own operation holds (a checkout's queue is its
repository's, shared by the repository's branches) is refused with the
definite internal error `queue_reentered` if the holder still runs 20 s
later, instead of waiting for itself for good; it never ran, so nothing
changed. The engine runs its cycles, their timers and the history steps
they start in its own async context (the one it was made in), never in a
caller's: a holder that started a cycle (a publication with a receipt, a
queue that drained) passes on no held keys.

A reset deletes the tracked files over the file limit with the directory;
they come back from Git once the checkout is installed again (its new Git
directory, `updateCheckouts`).

## After a restore of the server's database

A restore of the server's database takes the workspace store and the branch
heads back to the restore point, while a worker keeps what it integrated,
published and committed after it. The server's restore settlement carries
each account's store past the sequences it gave out, so the store never
gives this worker's base sequence out again for other content, and refuses
its acknowledgement of it: `conflict` reason `base_restored {sequence,
root}`, the restored head.

- **Rebase** (`rebase`). `readSnapshot` takes the refusal before anything
  else in the cycle: it fetches what the worker lacks of the restored head's
  tree (its base's snapshot as `have`), makes that snapshot the base (except
  where the worker left paths alone outside its scope, `baseOver`, as a lost
  base root's fallback does), records `restoreRebase` in the same
  transaction, and acknowledges it. The cycle then merges as any other: base
  the restored head, ours the disk (the work since the restore point), theirs
  the current snapshot (the restored workspace, the settlement's re-applied
  deletions, and what other workers published since). This worker's work is
  published on top; where both sides changed a path it conflicts as always;
  nothing older is applied over newer. With no snapshot both share (`root`
  null: the store kept it for the restore window only) the base is the empty
  tree and that merge works as a first copy does (a file that differs is a
  `first_copy` conflict, nothing is deleted). The save of the merge's result
  ends `restoreRebase`. The other reads of the snapshot (a stop's refresh, a
  reset, a carry, a recheck) rebase the same way.
- **A base that is a mix.** While [the first look](#after-a-start-the-first-look)
  lasts, and as long as a stop ended it before its time, the files of checkouts
  without a turn have an older base than the rest (`behind`: where the base differs
  from its own snapshot). Against the restored head, what others changed in between
  would count as taken back here, and be published. So the base has nothing of such
  a file: it merges as in a first copy, and one that differs is a conflict. A rebase
  during the first look ends it (`endFirstLook`): one merge takes all that this
  worker holds, and looks at it.
- **Branches the restore lost** (`reconcile`). Until that merge, a checkout
  this worker holds whose branch the snapshot no longer lists, and at whose
  directory the restored head has nothing (or there is no restored head), is
  one made after the restore point: it is kept (`restoreKept`, with its
  workbench), never removed. A kept checkout is masked from then on: its
  files and its commits stay as they are, never published, written, moved or
  deleted, and its history step does not run (the publication state names
  it, `checkout_kept_after_restore`). The log, and `otti workspace status`
  (that code's message), say how to bring it back: create the branch again.
  Under another name, take this checkout's commits into that branch's
  checkout (`git reset --hard <branch>`, or a merge) and copy its uncommitted
  files, publish, then delete the kept directory. A kept directory deleted on
  disk is forgotten, and goes as a deleted branch's checkout does, its
  branch's commits with it. A branch deleted after the restore point and
  deleted again by the settlement has its directory in the restored head, and
  goes as a deletion.
- **The branch made again under the same name.** The snapshot lists
  another branch at the kept directory (a branch created again under the
  name, or a project made again under the slug), so the kept checkout moves
  aside, to `projects/<slug>/.kept-after-restore/<branch>` (the branch's own
  sub-path, slashes included), and the new branch's checkout comes in its
  place as on any worker. The same branch listed again (a restore undone) is
  no new branch: its checkout stays kept.
  - **Names.** The authority picks the first name whose directory and ref
    `refs/r5d/kept/<branch>` are both free (`keptAsideTarget`): an earlier
    kept copy of the name gives `<branch>-2`, `-3`, … (a branch beneath a
    copy's name, `feat/x` under `feat`, takes the suffix where they meet).
    Git refuses a ref component that starts with a dot, so no branch
    directory is ever `.kept-after-restore`.
  - **The move** (`keepSyncedCheckoutAside`). Where it goes is recorded
    first (`moving`, with the workbench at the directory then: the new
    branch's cannot register there before the move), so an interrupted move
    is finished there, after a restart too. Then: the ref keeps its commits
    in the project's repository; its HEAD is detached at them, and its
    branch's ref (and mirror ref) freed, so `installLinkedWorktree` installs
    the new branch's checkout as it always does; its workbench is archived,
    its record and runs kept (a workbench's directory is its branch's, which
    the new branch's takes: `expectedCwd`, `assertNonOverlappingCheckout`);
    then the directory moves and `git worktree repair` follows it. The
    engine drops the old checkout's row, stat rows and conflicts, its base
    and disk tree there, and delivers the new branch's files in the same
    cycle.
  - **While it waits.** A process started from it, the worker's own Git
    work in its repository, a Git operation in progress in it (an index
    lock, a merge, a rebase) or something already at the destination: it
    stays as it is, masked, and so does the new branch, whose files are not
    delivered here (`delivered` is false for the directory, its installation
    waits, and a conversation's registration of it is refused, retryably,
    `checkout_not_in_snapshot`). The log says so once (again only when what
    it waits for changes); a cycle tries again after 30 s, doubling to 10
    minutes, and the end of a run or of a Git queue tries at once.
  - **Never synchronized.** `.kept-after-restore` directly under a project's
    directory is excluded from the engine's scope (`isKeptAsideEntry`, any
    case: `scope.ts`), so nothing in it is ever published, written or
    deleted: the scans, the watcher, the burst check and the apply step all
    pass it over, whatever happens to the entry. The log and `otti workspace
    status` (`workspaceSync.keptAside`) say where it went, its commit, and
    how to bring it over: in the new checkout, `git merge <sha>` (or `git
    reset --hard <sha>`; for a project made again, a `git fetch` of the copy
    first: its repository is another one), copy the uncommitted files, and
    publish.
  - **Deleted.** A copy deleted on disk is forgotten (`forgetKept`): its ref
    and its worktree registration go, and with them its commits on this
    worker, as its notice says. The cycle that notices it starts at once: on
    Linux the directory holding each copy is watched (an external watch: the
    copies themselves are not), and macOS's recursive watch reports it.
- **History** (`requestHistory`, `mirrorInnerIdle`). The checkout
  inventory of a worker that advertises `restoreLabel` names the newest
  restore, with the heads it was read with. When it changes from the one
  this worker last recorded (`history-restore.json` beside the manifest), each
  checkout held then is marked, until its next history step: where its head
  did not move and the server's is an ancestor of it (the restore took the
  branch back), the step publishes the head again (a fast-forward) instead of
  adopting the older one; one that moved on from it is adopted; one that
  diverged from it is neither (`history_diverged_after_restore`, tried
  again) until this checkout's head moves (a commit publishes it, as any
  local commit does) or meets the server's. While the inventory cannot be
  read, the heads come without their restore, and a server's head that leaves
  out commits of an unmoved local one waits (`history_restore_unknown`). A
  step that read no inventory (a publish the server asks for) knows of no
  restore and leaves such a head to the next run.
- **Older workers.** A worker whose release predates `base_restored` cannot
  parse the refusal when a restore happens: its cycles fail and are tried
  again, so it publishes and applies nothing and keeps its files, until it
  updates and rebases. Its history steps still adopt a head the restore took
  back: such a commit stays in its checkout's reflog and
  `refs/r5d/mirror/<branch>`, and its files on disk, which the rebase
  publishes. The same goes for a worker updated after the restore: it
  recorded no label before it.

## First copy

The objects come first (four reads at once, `store-client.ts`), then the
folders ([made whole](#folders-made-whole-foldersts)), then the files that are
in none of them. The state has an entry for each file before it is in its
place, written some thousand at a time (`putManyStats`): hundreds of thousands
in one transaction would hold the event loop up for seconds. The copy is
complete with the transaction that records its base (`hydrated`): `whenReady`
ends there, while the disk still takes what was written (Durability) and the
next cycles look at the folders again. Nothing runs in the workspace before.

One that was cut short goes on (`resumeFirstCopy`): the files that the state
has and that are in their place are its base, so what another worker changed
meanwhile is an update to them, and no conflict.

A worker with no base starts from the empty tree at sequence 0
(`initialize`), whether its account has snapshots yet or not: its first
cycle fetches every object of the current snapshot and writes the files. A
file the disk already holds that is the snapshot's is taken as it is; one
that differs from it stays on disk and stops as `first_copy` (a first copy
never guesses; the remediation resolves each), whatever the checkout's Git
says about it: the index is this worker's own state and proves nothing about
where the snapshot's version started, and the snapshot records no branch
head a checkout's files were published over. A file only the disk holds is,
against the empty base, this worker's addition, and is published: so a file
deleted elsewhere since this worker last synchronized comes back (without a
base, nothing tells it otherwise). An installed checkout the snapshot does
not list is recorded and removed only when its branch moved (the snapshot
lists it elsewhere) or was deleted (the inventory says so); one of a live
branch the snapshot lists nowhere yet (the server is still writing the
account's checkouts) takes no part until it does. A state that cannot be
read (damaged, another installation's, a newer release's) never turns into a
first copy: the engine does not open, what needs it is refused as
`workspace_sync_unavailable` naming why, and the publication state shows it.
A worker that imported its first base from the older engine's outer
repository (`outer.git`) keeps that base; the outer repository is no longer
read.

## After a start: the first look

While the worker didn't run, anything can have changed on its disk, so a start
compares every file with the stat cache. That takes a minute for a million files,
and ten on a busy computer. An update starts the worker again in the middle of
people's work, so it looks at one checkout after the other, those used last
first, and each synchronizes from then on. With 540 checkouts of 2,000 files on
a busy Linux server, a change in the one used last went out after 1 to 2 s
instead of 85 to 113, and all were looked at after about as long as before (75
and 120 s).

- **Until its turn** a checkout that this worker held at the start takes no part
  (`notLookedAt`): it is masked like one that a reset writes. Nothing in it is
  read, written or published, its base and disk tree stay as they were, and
  publications carry the snapshot's version of it. The workspace's own files and
  checkouts that are new here synchronize from the first cycle on. One whose branch
  was deleted or renamed elsewhere goes or moves at once.
- **The order** (`toLookAt`): first those that somebody waits for (a
  conversation's `sync`, a carry), and those whose files aren't all here. Then by
  use: when a command or terminal last started or ended there (`lastUsed`, for the
  time before the start), a file tool wrote, its Git wrote the index or the
  reflog, or the watcher saw a change (on Linux it watches a checkout only from
  its turn on). A cycle saves the latest of them with its changes
  (`savedActivity`), since an editor leaves no trace in Git.
- **A cycle takes some of them** (`takeLooks`), as many as fit in about a second
  and at most 64, and the next one follows at once. It also takes whatever changed
  meanwhile in those that had their turn. On Linux a checkout's directories are
  watched right before it is scanned: what changes after the scan came by is an
  event.
- **A cycle that fails** leaves its checkouts for the next one. But they had
  their turn once what they hold is saved, also where another worker published
  first: with others that publish all the time, the look would else begin again
  with the same ones, over and over.
- **A stop** ends the look (`endFirstLook`): everything takes part again and is
  scanned once while the worker is stopped (`lookOnce`), as on a worker that is
  stopped at its start, which has no first look. So one repair is about all that
  the disk holds. A large-content stop that waits for its recheck (Settling) only
  interrupts it. There is none either before a first copy is complete.
- **What follows a checkout's turn:** its history step (`historyDue`), which brings
  its Git to the commits whose files came with the cycle, and the files it has
  from its own Git. Once cycles have failed for a minute, no history step waits.
- **What waits for all of them:** a `sync` of the whole workspace, a worker's
  removal, the sweep of gitfiles, and the collection of local objects.
- **Moved content** (`moves.ts`): a file that is gone from a checkout whose turn
  is still to come explains the same content elsewhere (`statsHolding`), and
  departures are remembered until the look is through.
- **An update** waits for a moment without a cycle, and new commands wait for the
  update. But the look has one cycle follow the other, and so do other workers for
  as long as they publish all the time. So once nothing else holds the update, no
  cycle starts by itself until 30 seconds after the running one has ended (`pauseCycles`;
  the history runs pause with them, `pauseForUpdate` in `personal/runtime.ts`, and what
  runs has a minute to end); one that somebody waits for runs. The next process begins the look anew: what the one
  before had not looked at still has its older base.
- **A checkout without its `.git`** doesn't get it back before its turn
  (`isWhole`): somebody may have moved half of its folder away.
- **One that has another name now** has its turn before anything is said or done
  about it, unless its folder is only at the old place, where it just moves.
  Whatever else is there, only a look tells whether somebody moved or deleted it
  while the worker was off.
- **Reported** as `firstLook` in the publication state: since when, how many
  checkouts, and how many had their turn.

## Watching

- **Linux:** one inotify watch per synchronized directory, made through
  `bun:ffi` (`inotify.ts`): one descriptor, drained by a reader thread of
  its own, so a busy event loop never overflows the kernel's queue (30,000
  files written while it was blocked: 90,000 events, none lost). About
  0.4 KB per watch in the worker and 100,000 directories watched in about
  1.5 s on a Linux x64 server (Bun's `fs.watch` took 1.8 KB and 1 s for its
  watches alone). A recursive watch would also watch every ignored directory
  (530,000 in one large workspace, past its host's 499,364 inotify watches).
  Overflow (`IN_Q_OVERFLOW`) watches everything again and scans the
  workspace; a failure (no inotify instance, the reader thread ended, a
  watch refused for any reason but the limit) falls back to scanning the
  whole workspace, and the watcher is started again 5 minutes later,
  doubling to an hour while it keeps failing.
- **A directory this account may not read (Linux)**, as a database container
  makes one in a checkout, can't be watched, listed or entered. What is in it is
  unknown, never gone: what is watched there stays watched, and the engine is
  told of what couldn't be looked at, finds out why, and stops the worker if it
  is synchronized (`unsafe_file`). The watcher keeps the directory's stats
  (`unreadable`). Once its rights change or something else takes its place, it is
  watched and looked at again with all that is in it.
- **During a stop** changes start a cycle at most every five seconds
  (`STOPPED_CYCLE_MS`). It takes none of them, asks storage for the snapshot, and
  lets the history steps send the commits made meanwhile. While an agent repairs
  what the stop is about, the worker holds those steps back until it is done
  (`pausedFor`, `personal/runtime.ts`).
- **The watch limit (Linux):** `OTTI_WORKSPACE_WATCH_LIMIT`, else half of
  `fs.inotify.max_user_watches` (the other half stays for the user's other
  programs), else 4,096 where that cannot be read; read again every 5
  minutes while directories stay unwatched, so a raised setting is put to
  use. Past it, or once inotify refuses a watch for want of watches
  (`ENOSPC`, `ENOMEM`: other programs hold the rest; tried again 5 minutes
  later), the watcher does not give up: the directories it cannot watch
  stay **unwatched subtrees** (each one's parent is watched, so its own
  creation, deletion or move is still reported), and the engine scans them
  instead. Giving up past the limit (watching nothing and scanning the
  whole workspace a minute after each scan) would cost 1.5 cores while
  idle at 1,000,000 files, and minutes for every change to publish.
  - **Which ones.** Siblings are watched in the order of their checkout's
    last activity (`rankOf`: a change reported or found there, a file
    tool's write, a run that ended there; before any, when its Git last
    wrote its index or reflog), the workspace root's own directories first,
    so what goes unwatched is what changed least lately. A checkout that
    the watcher leaves (partly) unwatched and that becomes active is watched
    within a second, in place of checkouts idle for 10 minutes or more
    (`adoptActive`, `roomFor`), which are scanned from then on; one that
    finds no room tries again a minute later. Room that frees up
    (directories deleted) goes to the highest-ranked unwatched subtrees by
    itself, at most every 30 s. A subtree watched again is reported once
    its watches are in place, so the engine scans it.
  - **What is scanned.** The unwatched subtrees on a schedule (below), those
    of a run's scope when the run ends, and all of them by a remediation's
    check and its confirmation. Every change elsewhere comes from events, so
    it publishes in seconds; a change in an unwatched subtree waits for the
    next scan unless a run or a file tool reports it.
  - **Status.** `r5dctl workspace status` names the directories watched,
    the limit and where it comes from, the unwatched subtrees, the last
    scan of them (how long it took, the directories and files it found) and
    the next one, and how far to raise `fs.inotify.max_user_watches` to
    watch them all; the log says when there come to be unwatched subtrees,
    with the same numbers, and when there are none any more.
- **The scans that stand in for watching** (`scheduleStandInScan`): of the
  unwatched subtrees, or of the whole workspace where no watcher works
  (another platform, or a failed watcher). The next one comes 2 s after one
  that found changes (without a watcher, also after a cycle that did), else
  a minute after the last one, doubling while scans of a second or more keep
  finding nothing, up to 10 minutes; never sooner than nine times as long as
  the last one took, so they take at most a tenth of the time. Cycles that
  other workers' publications start never put them off.
- **macOS:** two recursive FSEvents watches from the start on, of the
  workspace and of the directory that holds the checkouts' Git directories
  (`externalHolder`). Bun rebuilds its stream on every watch added or closed,
  losing events meanwhile: a watch for each checkout would need a probe and a
  full scan after every branch that is created, archived or set up (1.14
  million files: two and a half minutes at 1.5 cores on an Intel iMac). When
  macOS drops events (the worker's process stood still while more than a few
  hundred files changed), it says so with an event for each watched directory
  itself, which starts a full scan. So a reconnection needs none: scanning
  after each failed poll would keep a large workspace's computer busy for as
  long as its connection is bad (897,000 files: 80 s at 1.5 cores each time).
- **Windows:** one recursive watch of the workspace, and one of the directory
  that holds the checkouts' Git directories (`externalHolder`), since a watch
  of each would keep Windows from deleting or renaming it. Each is
  `ReadDirectoryChangesExW` with a buffer of 1 MB (`windows-watch.ts`), read
  by a thread of its own: Bun's recursive `fs.watch` reads them into 4 KB on
  the event loop and named 622 of 5,000 files another process wrote, this one
  all of them. A ReFS drive, as a Dev Drive is one, has only
  `ReadDirectoryChangesW`, whose events don't say what is a directory: the
  thread looks. A buffer that runs over asks for a full scan. A failure falls
  back to scanning as on Linux. An entry that Windows names by its short name
  (`PROGRA~1`) is looked for in its directory.
- **A packed repository is no change.** Git writes `info/refs` whenever it
  packs one, which the worker does itself every few hundred objects
  (`maintainPacks`). Whatever else changes in `info`, such as `info/exclude`,
  scans every checkout of the repository (264 of one project: 1.09 million
  files).
- The checkouts' Git directories (index, `HEAD`, reflog, `info/exclude`)
  are watched as external directories. A repository that the worker made has
  no `info/`, and one that isn't there can't be watched: the engine makes it,
  so that an `info/exclude` counts from the moment it is written.

## Durability

`state.sqlite` is WAL with `synchronous = FULL`. A cycle's transaction is
fsynced off the event loop instead (`SyncState.commit`): on a disk that still
writes a first copy, an fsync takes seconds. SQLite moves the log into the
database on the event loop, which waits for the disk there: not at all while
the engine writes many files (`diskBusy`), and otherwise as the worker's other
stores do, once an fsync was quick (`pacedLog` in `../../store-log.ts`; how
long the log's own takes counts for them too). The rare records
beside the cycles (a stop's incident, a history step, the files Git writes
itself) still wait there. What a state transaction
names is durable before it commits (`durable.ts`): local objects
(`LocalObjectStore.flush`), and the workspace files an apply wrote, which
the stat cache records (else a power loss could leave a file empty or old
that the cache calls new, and publish it as this worker's change). So is that
a checkout left its place, removed or moved (`makeGoneDurable`): back after a
power failure, its files would count as new here, for everyone.

**What a disk may take long for is named instead.** A disk can need minutes
for a first copy, and a `syncfs` waits for everything else that was written
too. So the state names folders made whole (`unflushed`) with the boot of the
system (`hostBootId`) and a stamp, the worker goes on, and `flushWorkspace`
waits for the disk in the background: one `syncfs` on Linux, one
`sync_volume_np` on macOS, in a process or a thread of its own. Windows has
neither for an account without administrator's rights: there each file is
handed to the drive without waiting for it (`windowsWriteOut`, a tenth of a
millisecond), and one real flush at the end makes all of them durable. Then
their names go. The name `""` stands for everything: a first copy, a large apply
while the disk still takes one, and what an apply wrote before it failed.
Until the names are gone:

- A file flush that would use `syncfs` fsyncs file by file.
- **Gone stays gone:** a path the state forgets (deleted here or elsewhere, a
  checkout moved, what a reset deleted) is gone for good first
  (`makeGoneDurable` fsyncs its directory). Back after a power failure, it
  would count as new here, for everyone.
- No local object is collected: the disk may go back to an older version.

A start that finds names looks at every file the state has in those folders
(`lookAfterStart`), before the first cycle and before the workspace counts as
there, and never through a link that somebody put in a folder's place.

- **After another boot** (a power failure, a crash of the system) files can be
  missing, empty or half written, and would count as changed or deleted here,
  for everyone. Every file is read (`afterPowerFailure`):
  - One that is missing, or holds a part of its content (with zeros where the
    disk had nothing yet) or another version the local store has, is written
    again as the state has it, from the local store.
  - One that changed since stays, like any change. Its ctime says so: no
    program can set it, and what a disk kept of a file is never newer than
    what the worker saw.
  - One that holds anything else, although its ctime is no later, stays too,
    but without a base, so that it is a conflict: nobody can tell a damaged
    file from the work of somebody whose clock was behind for a while, or who
    moved an older folder there.
- **In the same boot** the system still has every write, and goes on. A file
  that looks as recorded is as recorded, and a missing one was deleted
  meanwhile. Not if the disk was pulled out: then the same is done as after
  another boot. Two signs tell: a damaged file, or a missing stamp. The stamp
  is a small file beside the state (`workspace-sync/unflushed`), written after
  the folders came into place and never flushed, so a disk that went back to a
  state before that as a whole (APFS and Btrfs do) lacks it.

The system can stop again meanwhile. So before the first file is written
again, the state says that whatever is in those places is the worker's own
(`STILL_TO_WRITE`); else the empty files of a second power failure would be
newer than the state, and pass for somebody's.

Tried with a VM killed right after a first copy, and killed again while the
worker wrote the files again: thousands of files were empty each time, all
came back, and nothing was published.

**Everything else is durable before the state names it.** Up to 16 files are
fsynced with their directories, more by one `syncfs` of the file system
(`sync -f`). On macOS, where fsync leaves the data in the drive's cache,
every file and directory is fsynced, then one `F_FULLFSYNC` (through
`bun:ffi`) per file system flushes the drive once for the whole batch
(through the first file seen on it, or its nearest directory still there
when that file is gone meanwhile). On Windows a file is flushed through a
handle that may write to it, and no directory is: NTFS journals its own.
Measured on a Linux x64 server (ext4 on md RAID) for objects: 16 files 34 ms
either way, 200 files 364 ms fsynced against 20 ms, 4,000 files 7 s against
140 ms; for an apply's files: 1 file 8 ms, 16 files 54 ms, 200 files 22 ms,
4,000 files 155 ms, 64 MiB in 200 files 279 ms. A syncfs also waits for
unrelated dirty data on that file system. Measured on macOS (APFS in an
Apple Virtualization VM): an `F_FULLFSYNC` costs about 6 ms when anything
was written since the last one and almost nothing otherwise; 16 files took
7 ms against 15.9 ms with one `F_FULLFSYNC` each, 200 files 8.6 against
8.4 ms, 2,000 files 34 against 25.6 ms. One per file is as cheap only
while nothing else writes meanwhile (inferred from those timings); the
batch bounds it at one flush. Every read
verifies an object's id: a damaged file (a power loss can leave one empty)
is deleted and reads as missing, and writing the object again replaces it.
A missing local object is fetched again from storage while a snapshot
storage keeps holds it. Otherwise a lost base root becomes the snapshot
storage keeps as this worker's slot (fetched again if the local store lost
it too; outside this worker's scope it follows the disk tree, so nothing
left alone turns into a deletion), else the base is empty; a lost disk-tree root becomes the
base, a lost snapshot root is no `have` any more, and a pending publication
naming it is merged again; paths whose entry it is lose their base and
disk-tree entries and are read from disk again. A publication in flight is
recorded in `pending` before it is sent; an exact repeat of an accepted
publish returns the same result, so a lost answer or a restart repeats it.
