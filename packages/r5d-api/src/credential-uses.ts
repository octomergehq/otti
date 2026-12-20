/**
 * The clients a sign-in serves, and what taking its access away does:
 * one place for the machine and browser settings' Shut down or remove,
 * Settings → CLI & API's Change access, `otti account browsers shutdown` and
 * `remove`, and the server's removal of a worker or remote (which `otti
 * account workers remove` asks for), so they take the same access
 * away and say the same about it.
 *
 * A sign-in (a device sign-in or an API key) lists the browsers, workers and
 * remotes registered with it (`usedBy`); each needs a scope of it
 * (`MACHINE_NEEDS`). otti on a machine uses its device sign-in. Signing one
 * client out either narrows the sign-in to what the rest of the machine still
 * needs ("only this machine", `scopesWithout`) or revokes it ("the whole
 * machine"); `machineSignOutPlan` says which and what changes.
 */
import { OTTI_COMMANDS } from "./command-names";
import { allowedCredentialScopes, CREDENTIAL_SCOPES, credentialAllows, normalizeCredentialScopes, remoteAccessOf, type CredentialScope, type RemoteAccess } from "./credential-scopes";

/** A browser, worker or remote registered with a sign-in, and whether it is connected now. */
export type CredentialUse = { kind: "browser" | "worker" | "remote"; label: string; live: boolean };
export type CredentialUseKind = CredentialUse["kind"];
/** One client of a sign-in, by kind and label. `name`: what people call it when its
 * label is generated (a browser's host name); texts show it, matching stays by label. */
export type MachineUse = { kind: CredentialUseKind; label: string; name?: string };
/** What signing a client out reads of its sign-in. `workerLabel`: the one label an
 * enrollment's sign-in connects. */
export type SignInAccess = { type: "device" | "api_key"; scopes: readonly string[]; usedBy: readonly CredentialUse[]; workerLabel?: string | null };

/** What each kind of client needs of its sign-in: a worker with a workspace runs only on a trusted host. */
export const MACHINE_NEEDS: Record<CredentialUseKind, CredentialScope> = { browser: "browser", worker: "full", remote: "remote" };

export const sameUse = (left: Pick<MachineUse, "kind" | "label">, right: Pick<MachineUse, "kind" | "label">) => left.kind === right.kind && left.label === right.label;

/** Whether a sign-in's `scopes` still serve `use`: a narrowed one refuses what needs more. */
export const servesUse = (scopes: readonly string[], use: Pick<MachineUse, "kind">) => credentialAllows(scopes, MACHINE_NEEDS[use.kind]);

/**
 * What `use` keeps of a sign-in that allows `scopes` when another client
 * leaves it: what it needs to connect (`MACHINE_NEEDS`), and for a remote
 * your secrets, when the sign-in gives them (Remote with secrets, which Full
 * access implies) and the server stores that scope (`grantable`: getSettings'
 * `installation.grantableScopes`; before its contract step a server
 * doesn't). Another client leaving takes no more from it than that client's
 * own access requires.
 */
const keptNeed = (scopes: readonly string[], use: Pick<MachineUse, "kind">, grantable: readonly string[]): CredentialScope =>
  use.kind === "remote" && credentialAllows(scopes, "remote:secrets") && (scopes.includes("remote:secrets") || grantable.includes("remote:secrets"))
    ? "remote:secrets"
    : MACHINE_NEEDS[use.kind];

/** What otti, scripts and the API use of a sign-in, and an agent host's Agent host (Otti Connect is no client a
 * sign-in lists in `usedBy`): kept when only a machine's client leaves it. */
const CLI_SCOPES: readonly CredentialScope[] = ["r5dctl:read", "r5dctl:write", "agents"];

/**
 * What the sign-in keeps when only `use` leaves it: what it allows for otti
 * and the API (and Agent host, where it names it: Full access spelled out
 * leaves it out, `allowedCredentialScopes`), and what the other clients
 * registered with it keep (`keptNeed`), short of anything that would still
 * serve `use` (for a remote, none of Remote, Remote with secrets and Full
 * access). So a remote with Full access that loses it because a browser or
 * worker leaves keeps Remote with secrets. Empty when nothing else needs it,
 * and for an enrollment, which connects only its label.
 */
export function scopesWithout(
  signIn: Pick<SignInAccess, "scopes" | "usedBy" | "workerLabel">,
  use: Pick<MachineUse, "kind" | "label">,
  grantable: readonly string[] = CREDENTIAL_SCOPES,
): CredentialScope[] {
  if (signIn.workerLabel) return [];
  const need = MACHINE_NEEDS[use.kind];
  const wanted = new Set<CredentialScope>([...CLI_SCOPES, ...signIn.usedBy.filter((other) => !sameUse(other, use)).map((other) => keptNeed(signIn.scopes, other, grantable))]);
  return normalizeCredentialScopes(allowedCredentialScopes(signIn.scopes).filter((scope) => wanted.has(scope) && !credentialAllows([scope], need)));
}

/** Whether `use` can leave the sign-in while the rest of the machine stays signed in. */
export const sharedSignIn = (signIn: Pick<SignInAccess, "scopes" | "usedBy" | "workerLabel">, use: Pick<MachineUse, "kind" | "label">) => scopesWithout(signIn, use).length > 0;

/** The clients besides `use` that the sign-in serves now. */
export function otherUses(signIn: Pick<SignInAccess, "scopes" | "usedBy">, use: Pick<MachineUse, "kind" | "label">): CredentialUse[] {
  return signIn.usedBy.filter((other) => !sameUse(other, use) && servesUse(signIn.scopes, other));
}

/** Whether otti on the machine can use the sign-in: a device sign-in, not an enrollment's, that allows it. */
export const ottiUses = (signIn: Pick<SignInAccess, "type" | "scopes" | "workerLabel">) => signIn.type === "device" && !signIn.workerLabel && credentialAllows(signIn.scopes, "r5dctl:read");

/** What losing each scope means, in a sentence. A narrower scope lost with
 * the wider one says it all: the CLI's reads go with its changes, a remote's
 * secrets with the remote. */
export const LOSS_TEXT: Record<CredentialScope, string> = {
  browser: `It can no longer connect ${OTTI_COMMANDS.browser}.`,
  remote: "It can no longer connect a remote.",
  "remote:secrets": "Its remotes' commands no longer get your secrets: no environment variables, secret files or git access.",
  agents: "It can no longer connect an agent host with Otti Connect.",
  "r5dctl:read": `${OTTI_COMMANDS.cli} and scripts can no longer use it.`,
  "r5dctl:write": `${OTTI_COMMANDS.cli} and scripts can only read with it: no more changes, such as starting agents.`,
  full: "It can no longer connect a worker with a workspace, approve sign-ins or manage devices and API keys.",
};

/** The remote access levels, least first, to tell a lower one from a higher one. */
const REMOTE_ACCESS_RANK: Record<RemoteAccess, number> = { restricted: 0, secrets: 1, full: 2 };

/**
 * What taking a sign-in from `current` to `next` changes: the scopes it
 * loses (for `LOSS_TEXT`; Agent host only where `current` names it, as Full
 * access spelled out leaves it out), the clients registered with it that it
 * served and no longer does, which disconnect, and the remotes that stay
 * connected with less: `restricts`, those that get none of your
 * secrets from now on, and `keepSecrets`, those that go from Full access to
 * Remote with secrets and keep your secrets without the agent credential.
 */
export function narrowingEffects(current: readonly string[], next: readonly string[], usedBy: readonly CredentialUse[]) {
  const lost = allowedCredentialScopes(current).filter((scope) => !credentialAllows(next, scope));
  const before = remoteAccessOf(current), after = remoteAccessOf(next);
  // The remotes it keeps serving, at a lower level than before.
  const lowered = REMOTE_ACCESS_RANK[after] < REMOTE_ACCESS_RANK[before] ? usedBy.filter((use) => use.kind === "remote" && servesUse(current, use) && servesUse(next, use)) : [];
  return {
    losses: lost.filter((scope) => scope === "full" || !lost.some((other) => other !== scope && other !== "full" && credentialAllows([scope], other))),
    disconnects: usedBy.filter((use) => servesUse(current, use) && !servesUse(next, use)),
    restricts: after === "restricted" ? lowered : [],
    keepSecrets: after === "secrets" ? lowered : [],
  };
}

/** Sign out only this client (keeping the rest of the machine signed in), or the whole machine. */
export type MachineSignOutWay = "only" | "whole";

/** What signing a client out does to its sign-in. */
export type MachineSignOutPlan = {
  /** `narrow`: the sign-in keeps `keeps`; `revoke`: it goes, with everything that uses it. */
  action: "narrow" | "revoke";
  keeps: CredentialScope[];
  /** What it loses, for `LOSS_TEXT`. */
  losses: CredentialScope[];
  /** The other clients registered with it that it served and no longer does: they disconnect, or can't reconnect. */
  signedOut: CredentialUse[];
  /** The other clients it still serves. */
  staySignedIn: CredentialUse[];
  /** The remotes that keep connecting, restricted: none of your secrets reach them. */
  restricted: CredentialUse[];
  /** The remotes that lose Full access but keep connecting with your secrets, without the agent credential. */
  keepSecrets: CredentialUse[];
  /** otti on the machine: still signed in, signed out, or not using this sign-in. */
  otti: "stays" | "signed_out" | null;
};

/**
 * What signing `use` out of its sign-in does: with `only`, the sign-in keeps
 * what the rest of the machine needs (`scopesWithout`, with the scopes the
 * server grants), unless nothing else needs it or it is an enrollment's,
 * which is then revoked; with `whole`, it is revoked.
 */
export function machineSignOutPlan(signIn: SignInAccess, use: Pick<MachineUse, "kind" | "label">, way: MachineSignOutWay, grantable: readonly string[] = CREDENTIAL_SCOPES): MachineSignOutPlan {
  const rest = way === "only" ? scopesWithout(signIn, use, grantable) : [];
  const otti = ottiUses(signIn);
  if (rest.length) {
    const effects = narrowingEffects(signIn.scopes, rest, signIn.usedBy);
    return {
      action: "narrow",
      keeps: rest,
      losses: effects.losses,
      signedOut: effects.disconnects.filter((other) => !sameUse(other, use)),
      staySignedIn: otherUses({ scopes: rest, usedBy: signIn.usedBy }, use),
      restricted: effects.restricts.filter((other) => !sameUse(other, use)),
      keepSecrets: effects.keepSecrets.filter((other) => !sameUse(other, use)),
      otti: otti ? (credentialAllows(rest, "r5dctl:read") ? "stays" : "signed_out") : null,
    };
  }
  return {
    action: "revoke",
    keeps: [],
    losses: narrowingEffects(signIn.scopes, [], signIn.usedBy).losses,
    signedOut: otherUses(signIn, use),
    staySignedIn: [],
    restricted: [],
    keepSecrets: [],
    otti: otti ? "signed_out" : null,
  };
}
