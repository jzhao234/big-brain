import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const LOCK_DIR = path.join(".bigbrain", "locks");
const LOCK_TIMEOUT_MS = 5_000;
const STALE_LOCK_MS = 30_000;
/** A lock this old is reclaimed even if its owner pid is alive (hung, or a reused pid). */
const ABANDONED_LOCK_MS = 10 * 60_000;
const RETRY_MS = 10;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

export function errorCode(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

function lockPath(vaultDir: string, notePath: string): string {
  const key = createHash("sha256").update(canonicalNotePath(vaultDir, notePath)).digest("hex");
  return path.join(vaultDir, LOCK_DIR, `${key}.lock`);
}

/**
 * The note's path relative to the real vault folder, with symlinks resolved,
 * so two paths to one file (a symlinked folder inside the vault) share a
 * lock. Falls back to the path as given when it can't be resolved.
 */
export function canonicalNotePath(vaultDir: string, notePath: string): string {
  return realNotePath(vaultDir, notePath) ?? notePath;
}

/**
 * Where a note really is, relative to the real vault folder, with symlinks
 * resolved; undefined when that is outside the vault or can't be worked out.
 * For access checks, which must fail closed.
 */
export function realNotePath(vaultDir: string, notePath: string): string | undefined {
  try {
    const root = fs.realpathSync(vaultDir);
    const abs = path.join(vaultDir, notePath);
    // Resolve the deepest part that exists, so a note in a folder that is
    // about to be created still gets one key however it was reached.
    let probe = abs;
    const rest: string[] = [];
    while (!lexists(probe) && path.dirname(probe) !== probe) {
      rest.unshift(path.basename(probe));
      probe = path.dirname(probe);
    }
    const real = path.join(fs.realpathSync(probe), ...rest);
    const rel = path.relative(root, real);
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
  } catch {
    // unresolvable (a dangling link, no permission): unknown
  }
  return undefined;
}

/** Whether the process that wrote a lock token (`pid:uuid`) still exists on this machine. */
function ownerAlive(token: string): boolean {
  const pid = Number(token.split(":")[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) === "EPERM"; // exists, owned by another user
  }
}

function removeStaleLock(file: string): boolean {
  try {
    const age = Date.now() - fs.statSync(file).mtimeMs;
    if (age <= STALE_LOCK_MS) return false;
    // Age alone doesn't prove the owner stopped writing (a long refresh, a
    // suspended process): reclaiming its lock would let two writers interleave.
    if (age <= ABANDONED_LOCK_MS && ownerAlive(fs.readFileSync(file, "utf8"))) return false;
    fs.unlinkSync(file);
    return true;
  } catch (err) {
    return errorCode(err) === "ENOENT";
  }
}

/** Serialize local processes that mutate the same vault-relative note path. */
export function withNoteLock<T>(vaultDir: string, notePath: string, fn: () => T): T {
  const file = lockPath(vaultDir, notePath);
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  // Lock files are created and deleted: keep them inside the vault too.
  assertInside(vaultDir, path.dirname(file));
  fs.mkdirSync(path.dirname(file), { recursive: true });

  for (;;) {
    try {
      fs.writeFileSync(file, token, { encoding: "utf8", flag: "wx", mode: 0o600 });
      break;
    } catch (err) {
      if (errorCode(err) !== "EEXIST") throw err;
      if (removeStaleLock(file)) continue;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting to write note: ${notePath} (lock file ${file})`);
      }
      Atomics.wait(sleeper, 0, 0, RETRY_MS);
    }
  }

  try {
    return fn();
  } finally {
    // A stale-lock recovery may have replaced this file. Never remove a lock
    // unless it is still the one acquired by this process.
    try {
      if (fs.readFileSync(file, "utf8") === token) fs.unlinkSync(file);
    } catch {
      // The mutation result is authoritative. A failed cleanup becomes a stale
      // lock and is recovered on the next write rather than masking the result.
    }
  }
}

/**
 * Throw unless `abs` really lives inside `rootDir` once symlinks are resolved.
 * The target may not exist yet, so its deepest existing ancestor is resolved.
 */
export function assertInside(rootDir: string, abs: string): void {
  const root = fs.realpathSync(rootDir);
  const rel = path.relative(rootDir, abs).split(path.sep).join("/");
  // lstat, not exists: a dangling symlink counts as present, so a write can't
  // follow it to create its target somewhere else.
  let probe = abs;
  while (!lexists(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  let real: string;
  try {
    real = fs.realpathSync(probe);
  } catch {
    throw new Error(`Refusing to write ${rel}: it goes through a broken symlink`);
  }
  if (real !== root && !real.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Refusing to write ${rel}: it resolves outside the vault (${real})`);
  }
}

function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Replace a file atomically using a temporary file beside it. A symlinked
 * file is written where it really lives: the link stays a link, and the
 * temporary file never lands in a folder the link merely passes through.
 */
export function atomicWriteFile(linkOrFile: string, content: string | Uint8Array): void {
  const file = lexists(linkOrFile) ? fs.realpathSync(linkOrFile) : linkOrFile;
  const dir = path.dirname(file);
  // Short, fixed-length name: a long target filename plus a suffix could pass
  // the filesystem's 255-byte name limit.
  const temp = path.join(dir, `.${randomUUID()}.tmp`);
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o666;
  let fd: number | undefined;
  fs.mkdirSync(dir, { recursive: true });

  try {
    fd = fs.openSync(temp, "wx", mode);
    if (typeof content === "string") fs.writeFileSync(fd, content, "utf8");
    else fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      fs.unlinkSync(temp);
    } catch {
      // Preserve the original write/rename result; abandoned temp files are
      // ignored by vault scans and can be removed independently.
    }
  }
}

/**
 * Create a file that must not exist yet, atomically: written, or copied, to
 * a temporary file beside it, flushed, then hard-linked into place. The link
 * fails rather than replace a file another program created meanwhile (an
 * editor, a sync client), where a rename would replace it. Returns false
 * when the file already exists. A copy streams from disk, so a large
 * attachment is never held in memory, and it gets ordinary permissions,
 * not the source's (a read-only file in an export stays editable here).
 */
export function createFileExclusive(
  dest: string,
  from: { content: string | Uint8Array } | { copyFrom: string },
): boolean {
  const dir = path.dirname(dest);
  const temp = path.join(dir, `.${randomUUID()}.tmp`);
  fs.mkdirSync(dir, { recursive: true });
  let fd: number | undefined;
  try {
    fd = fs.openSync(temp, "wx", 0o666);
    if ("content" in from) fs.writeFileSync(fd, from.content);
    else copyInto(fd, from.copyFrom);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    try {
      fs.linkSync(temp, dest);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return false;
      if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"].includes(code ?? "")) throw err;
      // A filesystem without hard links: an exclusive create still never
      // replaces a file, though a reader could see it half copied.
      try {
        fs.copyFileSync(temp, dest, fs.constants.COPYFILE_EXCL);
      } catch (copyErr) {
        if ((copyErr as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw copyErr;
      }
    }
    return true;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      fs.unlinkSync(temp);
    } catch {
      // never created
    }
  }
}

/** Copy a file's bytes into an open file, a megabyte at a time. */
function copyInto(fd: number, source: string): void {
  const src = fs.openSync(source, "r");
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let n = fs.readSync(src, buf, 0, buf.length, null); n > 0; ) {
      for (let off = 0; off < n; ) off += fs.writeSync(fd, buf, off, n - off);
      n = fs.readSync(src, buf, 0, buf.length, null);
    }
  } finally {
    fs.closeSync(src);
  }
}
