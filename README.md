# Octomerge's clients

The open-source clients of [Octomerge](https://octomerge.dev): the commands that connect your computers, your browser
and your scripts to an Octomerge server, where agents work.

| Folder | Package people install | What it is |
| --- | --- | --- |
| `packages/r5dctl` | `@octomerge/otti` (`otti`) | The command-line client: start, prompt and follow agent sessions, manage projects, workers and credentials, and read conversations from a terminal or a script. |
| `packages/r5d-worker` | `@octomerge/otti-worker` (`otti-worker`) | Connects a machine as a worker: agents run their commands, terminals and workspace there. `container/` holds its container image and Helm chart. |
| `packages/r5d-browser` | `@octomerge/otti-browser` (`otti-browser`) | Connects your own Google Chrome, so agents can work in your signed-in browser. `container/` holds its container image. |
| `packages/r5d-api` | `@octomerge/api` | The TypeScript client of the server's API, which the other clients use. |
| `packages/r5d-macos-vm`, `native/R5DMacOSVM` | `@octomerge/otti-macos-vm` (`otti-macos-vm`) | Runs macOS virtual machines on an Apple silicon Mac as workers. |

Each package's README says how to install, sign in and run it, with its options.

`packages/otti`, `packages/otti-worker`, `packages/otti-browser`, `packages/octomerge-api` and
`packages/otti-macos-vm` are the front doors: the packages people install. Each holds the command and starts its
working package (`@ricsam/r5dctl`, `@ricsam/r5d-worker`, …) at exactly its own version. The working packages keep their
original names (`@ricsam/r5d-*`), by which installed clients update themselves.

## Building

You need [Bun](https://bun.sh) 1.3 or newer and Node.js 18 or newer. Each package names the third-party packages its
sources import at the versions its release carries. The repository has no lockfile: `bun install` resolves what those
need, and `bunfig.toml` has it take only versions published at least 3 days ago.

```sh
bun install
bun run typecheck
bun run build
```

`bun run build` builds each working package's `dist/` as its release builds it: every module of `src/` compiled file
by file, ES modules and CommonJS (ES modules only for the worker and the browser, which run on Bun), its type
declarations, and the worker's bundled copy of the CLI. Third-party packages stay imports in it; a release carries them
in its packages. `bun scripts/build.ts r5dctl` builds one package and what it needs.

A build without a version is a development build. The worker and the browser report the version `development`, which
keeps their automatic updates off, so a server's release doesn't replace what you built. The CLI and the macOS VM
command don't update themselves: they report the version in their `package.json`, and so does the copy of the CLI
that the worker bundles for its agents, because a server accepts changes only from a CLI whose version names a
release it supports. Run from source, the clients report the same. `bun scripts/build.ts --version <version>` stamps
a version into the build, as a release does: the worker, the browser and the CLI report it.

To run a client from source without building it:

```sh
bun run r5dctl --help
bun run r5d-worker --help
bun run r5d-browser --help
bun run r5d-macos-vm --help
```

The macOS VM app is a Swift package: `swift build -c release --arch arm64` in `native/R5DMacOSVM`, on macOS 14 or
newer with Xcode's command line tools. The container images build from their folders; their READMEs say how.

## Releases

Octomerge builds each release from this source and publishes its packages to its npm registry,
`https://npm.octomerge.dev`, which the install commands name (`--registry https://npm.octomerge.dev`). Running clients
update themselves to the release their server names, unless they were started with automatic updates off. A tag
`v<version>` marks the commit a published release was built from.

A published package holds all the third-party code it runs, at the versions its release was built and tested with, so
installing or updating a client takes no other package from a registry. Its `THIRD-PARTY-LICENSES.txt` names them with
their licenses.

## Contributing

This repository mirrors the folders of Octomerge's main repository that make up its clients: every commit here comes
from there, with the same author dates. Issues are welcome. A pull request is welcome too: a maintainer ports the
change into the main repository, and it arrives here with the next mirrored commit, so the pull request itself is
closed rather than merged.

[Octomerge Connect](https://github.com/octomergehq/otti-connect), which connects the coding agents installed on a
computer, has its own repository.

## License

MIT License: see [LICENSE](LICENSE). The license grants no rights to the Octomerge and Otti names or logos, which
are trademarks: a fork that you distribute needs names of its own.

The macOS VM app (`native/R5DMacOSVM`, `packages/r5d-macos-vm`) runs Apple's macOS under Apple's license terms.
It includes no Apple software: macOS is installed from Apple's own restore images. Apple and macOS are trademarks of
Apple Inc., which isn't affiliated with Octomerge.
