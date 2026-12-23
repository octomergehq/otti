import fs from "node:fs";

/** Where macOS's DHCP server for VMs on its shared (NAT) network records the addresses it gives them. */
export const DHCP_LEASES_FILE = "/var/db/dhcpd_leases";

export type DhcpLease = { ip: string; mac: string; name?: string; leaseExpiry?: number };

/** A MAC address as six two-digit lowercase hexadecimal bytes, from the forms macOS writes: `1,7a:7f:3c:a8:9:4` in
 * the leases file (a type prefix, no leading zeros) or `7a:7f:3c:a8:09:04`. */
export function normalizeMac(value: string): string | null {
  const address = value.trim().replace(/^1,/, "");
  const parts = address.split(":");
  if (parts.length !== 6 || !parts.every((part) => /^[0-9a-fA-F]{1,2}$/.test(part))) return null;
  return parts.map((part) => part.toLowerCase().padStart(2, "0")).join(":");
}

/** The leases in the file's `{ key=value … }` blocks. */
export function parseDhcpLeases(text: string): DhcpLease[] {
  const leases: DhcpLease[] = [];
  for (const block of text.split("{").slice(1)) {
    const body = block.split("}")[0] ?? "";
    const fields = new Map<string, string>();
    for (const line of body.split("\n")) {
      const separator = line.indexOf("=");
      if (separator > 0) fields.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
    }
    const ip = fields.get("ip_address");
    const mac = normalizeMac(fields.get("hw_address") ?? "");
    if (!ip || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) || !mac) continue;
    const expiry = fields.get("lease");
    leases.push({
      ip,
      mac,
      ...(fields.get("name") ? { name: fields.get("name") } : {}),
      ...(expiry && /^0x[0-9a-f]+$/i.test(expiry) ? { leaseExpiry: Number.parseInt(expiry, 16) } : {}),
    });
  }
  return leases;
}

/** The address of the VM with `mac`: its newest lease. */
export function findLeaseAddress(text: string, mac: string): string | null {
  const wanted = normalizeMac(mac);
  if (!wanted) return null;
  const matches = parseDhcpLeases(text)
    .filter((lease) => lease.mac === wanted)
    .sort((left, right) => (right.leaseExpiry ?? 0) - (left.leaseExpiry ?? 0));
  return matches[0]?.ip ?? null;
}

export function readLeaseAddress(mac: string, file = DHCP_LEASES_FILE): string | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  return findLeaseAddress(text, mac);
}
