import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { writeAtomic } from "../core/atomic.js";

const SessionSchema = z.object({
  version: z.literal(1),
  /** Git tree of the working folder when the session's first prompt arrived. */
  base: z.string().nullable(),
  /** The user's messages, with secrets removed. */
  prompts: z.array(z.string()),
  /** How often the hook has sent Claude back since the last prompt. */
  blocks: z.number(),
  /** Set once the user has been told that no audit is running. */
  toldNoAudit: z.boolean(),
  /** The last completed check, so an unchanged diff is never paid for twice. */
  last: z.object({ diff: z.string(), prompts: z.number(), problems: z.array(z.string()) }).nullable(),
});
export type Session = z.infer<typeof SessionSchema>;

const MAX_AGE = 14 * 86_400_000;

/** Per-session files inside the git folder, where they can never be committed. */
export class SessionStore {
  constructor(private readonly dir: string) {}

  private file(id: string): string {
    return path.join(this.dir, `${createHash("sha256").update(id).digest("hex").slice(0, 32)}.json`);
  }

  load(id: string): Session | null {
    try {
      return SessionSchema.parse(JSON.parse(fs.readFileSync(this.file(id), "utf8")));
    } catch {
      return null;
    }
  }

  save(id: string, session: Session): void {
    writeAtomic(this.file(id), JSON.stringify(session), 0o600);
  }

  /** Deletes sessions that have not been touched for two weeks. */
  prune(now: number): void {
    try {
      for (const name of fs.readdirSync(this.dir)) {
        const file = path.join(this.dir, name);
        if (now - fs.statSync(file).mtimeMs > MAX_AGE) fs.rmSync(file, { force: true });
      }
    } catch {
      // Nothing saved yet.
    }
  }
}
