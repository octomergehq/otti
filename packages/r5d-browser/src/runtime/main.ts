import path from "node:path";
import fs from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { RuntimeId } from "@ricsam/r5d-api/runtime-protocol";
import { BrowserKeeper } from "./keeper";
import { serveBrowserKeeper } from "./ipc";
import { BrowserKeeperError } from "./protocol";
import { readPrivateFile } from "./private-paths";
import { isolatedBrowserRoot } from "./isolated-root";
import { createIsolatedChromiumRuntime, loadApprovedChromiumFactory, type ChromiumKeeperIdentity } from "./chromium-factory";

export const BrowserKeeperConfig = z
  .object({
    installationId: RuntimeId,
    userId: RuntimeId,
    instanceId: RuntimeId,
    releaseId: RuntimeId,
    root: z.string().refine(path.isAbsolute),
    factory: z.object({ approvalPath: z.string().refine(path.isAbsolute), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    adapters: z
      .array(z.object({ ownerId: RuntimeId, token: z.string().min(32).max(4096) }).strict())
      .min(1)
      .max(16),
  })
  .strict();

/** Only the built-in isolated REAL Chromium factory is reachable from this startup boundary. */
export async function startConfiguredBrowserKeeper(configPath: string): Promise<{
  socketPath: string;
  identity: ChromiumKeeperIdentity;
  close(): Promise<void>;
}> {
  const parsed = BrowserKeeperConfig.safeParse(JSON.parse(readPrivateFile(configPath, 128 * 1024).toString("utf8")));
  if (!parsed.success) throw new BrowserKeeperError("invalid_keeper_config");
  const config = parsed.data;
  const approval = loadApprovedChromiumFactory(config.factory.approvalPath, config.factory.sha256);
  const adapters = config.adapters.map((adapter) => ({
    ownerId: adapter.ownerId,
    hash: createHash("sha256").update(adapter.token).digest(),
  }));
  if (
    new Set(adapters.map((adapter) => adapter.ownerId)).size !== adapters.length ||
    new Set(adapters.map((adapter) => adapter.hash.toString("hex"))).size !== adapters.length
  )
    throw new BrowserKeeperError("duplicate_adapter_identity");
  const root = isolatedBrowserRoot(config.root, config.installationId, config.userId);
  let runtime: Awaited<ReturnType<typeof createIsolatedChromiumRuntime>> | undefined;
  // Exclusive lock precedes any browser launch; adapter replacement cannot construct another context.
  const keeper = new BrowserKeeper({
    directory: root.ledger,
    installationId: config.installationId,
    userId: config.userId,
    instanceId: config.instanceId,
    releaseId: config.releaseId,
    executor: {
      execute: (operation) => {
        if (!runtime) throw new BrowserKeeperError("runtime_unavailable");
        return runtime.executor.execute(operation);
      },
      dispose: async () => {
        await runtime?.executor.dispose?.();
      },
    },
  });
  const socketPath = path.join(root.ledger, "keeper.sock");
  try {
    try {
      const socket = fs.lstatSync(socketPath);
      if (!socket.isSocket() || socket.uid !== process.getuid?.()) throw new BrowserKeeperError("unsafe_socket_path");
      fs.unlinkSync(socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    runtime = await createIsolatedChromiumRuntime({ runs: root.runs, approval });
    const ipc = await serveBrowserKeeper({
      keeper,
      socketPath,
      authenticate: (token) => {
        const hash = createHash("sha256").update(token).digest();
        const adapter = adapters.find((candidate) => timingSafeEqual(hash, candidate.hash));
        return adapter ? { installationId: config.installationId, userId: config.userId, ownerId: adapter.ownerId } : null;
      },
    });
    let closePromise: Promise<void> | undefined;
    return {
      socketPath,
      identity: runtime.identity,
      close() {
        return (closePromise ??= (async () => {
          await ipc.close();
          await keeper.close();
        })());
      },
    };
  } catch (error) {
    await keeper.close();
    throw error;
  }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== "--config") throw new BrowserKeeperError("invalid_arguments");
    const service = await startConfiguredBrowserKeeper(process.argv[3]!);
    const stop = () => {
      void service.close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } catch {
    // No paths, approval/config bytes, tokens, browser launch stderr or page data on shared logs.
    process.stderr.write("Browser keeper startup failed; check private approval/configuration and exclusive state ownership.\n");
    process.exitCode = 1;
  }
}
