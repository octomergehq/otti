# @octomerge/otti-macos-vm

`otti-macos-vm` runs macOS virtual machines on an Apple silicon Mac as [Octomerge](https://octomerge.dev) workers: it downloads the signed and notarized VM app, creates a VM from Apple's restore image, and sets up its worker. It needs macOS 14 or newer and Node.js 18 or newer.

```sh
npm install -g @octomerge/otti-macos-vm --registry https://npm.octomerge.dev
otti-macos-vm doctor
otti-macos-vm create
```

`create` opens the new VM in its own window. Complete macOS Setup Assistant there, then double-click `/Volumes/My Shared Files/Octomerge Setup/Install Octomerge.command`: it installs the CLIs and opens a Terminal window that signs the VM in (approve its code with Full access) and starts its worker. `otti-macos-vm --help` lists every command, and `create --base-url <origin> --registry <origin>` sets a VM up for another server. The manual: [Run a worker in a macOS VM](https://docs.octomerge.dev/get-started/macos-worker).

The install gets the current release, and running it again updates it; existing VMs stay as they are, and the worker in each VM updates itself. VMs created by earlier versions move to this version's storage, `~/Library/Application Support/Octomerge/macos-vms`, at its first command, and get its setup folder; in such a VM whose installer ran, open `Update Earlier Setup.command` from that folder once.

This package holds the `otti-macos-vm` command. It runs `@ricsam/r5d-macos-vm`, its working package, at exactly the same version; that package does the work and keeps its name.

## License

MIT License; see [LICENSE](LICENSE). The license grants no rights to the Octomerge and Otti names or logos, which are trademarks.

The Otti macOS VM app runs Apple's macOS under Apple's license terms. It includes no Apple software: macOS is
installed from Apple's own restore images. Apple and macOS are trademarks of Apple Inc., which isn't affiliated
with Octomerge.
