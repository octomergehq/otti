import type { Stats } from "node:fs";
import { libcNames } from "./inotify";

/**
 * What a directory passes on to whatever is made in it, as text: its group,
 * from a set-group-ID directory (on macOS from every one), and entries of its
 * access control list. A rename passes nothing on, so a folder made elsewhere
 * and moved is like one made in its place only where both say the same.
 */
export async function passesOn(directory: string, stat: Stats): Promise<string> {
  const group = process.platform === "darwin" || stat.mode & 0o2000 ? String(stat.gid) : "";
  return `${group}\n${(await (access ??= loadAccess().catch(() => () => "")))(directory)}`;
}

let access: Promise<(directory: string) => string> | undefined;
/** Node reads no access control lists, the C library does. */
async function loadAccess(): Promise<(directory: string) => string> {
  if (process.platform === "win32") return () => "";
  const { CString, dlopen, FFIType } = await import("bun:ffi");
  const text = (value: string) => Buffer.from(`${value}\0`);
  if (process.platform === "darwin") {
    const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
      acl_get_file: { args: [FFIType.cstring, FFIType.i32], returns: FFIType.ptr },
      acl_to_text: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
      acl_free: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    const ACL_TYPE_EXTENDED = 0x100;
    return (directory) => {
      const list = symbols.acl_get_file(text(directory), ACL_TYPE_EXTENDED);
      if (!list) return "";
      const entries = symbols.acl_to_text(list, null), lines = entries ? new CString(entries).toString().split("\n") : [];
      if (entries) symbols.acl_free(entries);
      symbols.acl_free(list);
      return lines.filter((line) => line.includes("_inherit")).map((line) => line.replace(",inherited", "")).join("\n");
    };
  }
  // Linux keeps them apart, as the directory's default access control list.
  const attribute = text("system.posix_acl_default");
  for (const name of libcNames())
    try {
      const { symbols } = dlopen(name, { getxattr: { args: [FFIType.cstring, FFIType.cstring, FFIType.ptr, FFIType.u64], returns: FFIType.i64 } });
      return (directory) => {
        const size = Number(symbols.getxattr(text(directory), attribute, null, 0));
        if (size <= 0) return "";
        const value = Buffer.alloc(size);
        symbols.getxattr(text(directory), attribute, value, size);
        return value.toString("hex");
      };
    } catch {
      // Not this C library: the next one.
    }
  return () => "";
}
