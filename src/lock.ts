import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { projectKey } from "./paths.ts";

export interface LockHolder {
  pid: number;
  agent: string;
  since: number;
}

export interface LockLease {
  cwd: string;
  path: string;
  holder: LockHolder;
  release(): void;
}

export type LockAttempt =
  | { ok: true; lease: LockLease }
  | { ok: false; holder: LockHolder };

const localLocks = new Map<string, LockLease>();

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function parseHolder(lockPath: string): LockHolder | undefined {
  try {
    const value = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<LockHolder>;
    if (!Number.isInteger(value.pid) || !value.agent || !Number.isFinite(value.since)) return undefined;
    return { pid: value.pid as number, agent: value.agent, since: value.since as number };
  } catch {
    return undefined;
  }
}

export class WriterLock {
  private readonly locksDir: string;

  constructor(locksDir: string) {
    this.locksDir = locksDir;
  }

  private pathFor(cwd: string): { realCwd: string; lockPath: string } {
    const realCwd = realpathSync.native(cwd);
    return { realCwd, lockPath: path.join(this.locksDir, `${projectKey(realCwd)}.lock`) };
  }

  inspect(cwd: string): LockHolder | undefined {
    const { realCwd, lockPath } = this.pathFor(cwd);
    const local = localLocks.get(realCwd);
    if (local) return local.holder;
    if (!existsSync(lockPath)) return undefined;
    const holder = parseHolder(lockPath);
    if (holder && processIsAlive(holder.pid)) return holder;
    if (holder && !processIsAlive(holder.pid)) {
      try {
        unlinkSync(lockPath);
      } catch {
        return holder;
      }
      return undefined;
    }
    return { pid: 0, agent: "unknown", since: 0 };
  }

  tryAcquire(cwd: string, agent: string): LockAttempt {
    const { realCwd, lockPath } = this.pathFor(cwd);
    const existingLocal = localLocks.get(realCwd);
    if (existingLocal) return { ok: false, holder: existingLocal.holder };

    mkdirSync(this.locksDir, { recursive: true });
    const holder: LockHolder = { pid: process.pid, agent, since: Date.now() };
    const contents = `${JSON.stringify(holder)}\n`;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let fd: number | undefined;
      try {
        fd = openSync(lockPath, "wx", 0o600);
        writeFileSync(fd, contents, { encoding: "utf8" });
        closeSync(fd);
        fd = undefined;
      } catch (error) {
        if (fd !== undefined) closeSync(fd);
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;

        const prior = parseHolder(lockPath);
        if (prior && !processIsAlive(prior.pid)) {
          try {
            unlinkSync(lockPath);
            continue;
          } catch {
            return { ok: false, holder: prior };
          }
        }
        return { ok: false, holder: prior ?? { pid: 0, agent: "unknown", since: 0 } };
      }

      const lease: LockLease = {
        cwd: realCwd,
        path: lockPath,
        holder,
        release: () => {
          if (localLocks.get(realCwd) !== lease) return;
          localLocks.delete(realCwd);
          const current = parseHolder(lockPath);
          if (current?.pid === holder.pid && current.agent === holder.agent && current.since === holder.since) {
            try {
              unlinkSync(lockPath);
            } catch {
              return;
            }
          }
        },
      };
      localLocks.set(realCwd, lease);
      return { ok: true, lease };
    }

    return { ok: false, holder: { pid: 0, agent: "unknown", since: 0 } };
  }
}
