import { AsyncLocalStorage } from "node:async_hooks";
import type { Note } from "./types.js";
import type { Vault } from "./vault.js";

/** One note write: the note as it was (undefined when the write created it) and as it is now. */
export interface NoteWrite {
  vault: Vault;
  before: Note | undefined;
  after: Note;
}

const recorder = new AsyncLocalStorage<NoteWrite[]>();

/**
 * Run fn and collect every note the vault writes while it runs (awaited when
 * fn is async). Each call records into its own list, so concurrent requests
 * on one server never see each other's writes.
 */
export async function recordNoteWrites<T>(
  fn: () => T,
): Promise<{ result: Awaited<T>; writes: NoteWrite[] }> {
  const writes: NoteWrite[] = [];
  const result = await recorder.run(writes, fn);
  return { result, writes };
}

/** Called by the vault after each note it writes; a no-op outside recordNoteWrites. */
export function noteWritten(vault: Vault, before: Note | undefined, after: Note): void {
  recorder.getStore()?.push({ vault, before, after });
}
