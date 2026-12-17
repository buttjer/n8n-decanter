import { commitWorkflowDir, isGitRepo } from "./git.mts";
import type { McpClient } from "./mcp.mts";
import { pullWorkflow } from "./pull.mts";
import { findWorkflowDir } from "./state.mts";
import type { Log } from "./types.mts";

const DEFAULT_DEBOUNCE_MS = 400;

export interface MirrorClock {
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

const realClock: MirrorClock = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface Mirror {
  schedule(id: string): void;
  drain(): Promise<void>;
  takeNotices(): string[];
}

export interface MirrorOptions {
  mcp: McpClient;
  root: string;
  workflows: string[];
  commitOnPull: boolean;
  liveMirror: boolean;
  log: Log;
  debounceMs?: number;
  clock?: MirrorClock;
  refresh?: (id: string) => Promise<void>;
  isGitRepo?: (dir: string) => Promise<boolean>;
}

interface WorkflowMirrorState {
  timer?: unknown;
  running: boolean;
  queued: boolean;
}

export function createMirror(opts: MirrorOptions): Mirror {
  const { mcp, root, workflows, commitOnPull, liveMirror, log } = opts;
  const clock = opts.clock ?? realClock;
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const gitCheck = opts.isGitRepo ?? isGitRepo;
  const refresh = opts.refresh ?? defaultRefresh;

  const state = new Map<string, WorkflowMirrorState>();
  const inFlight = new Set<Promise<void>>();
  const warned = new Set<string>();
  let gitOk: boolean | undefined;

  const warnOnce = (key: string, message: string): void => {
    if (warned.has(key)) return;
    warned.add(key);
    log.warn(message);
  };

  const notices: string[] = [];

  const tracked = (id: string): boolean => workflows.includes(id) || findWorkflowDir(root, id) !== null;

  async function defaultRefresh(id: string): Promise<void> {
    const dir = findWorkflowDir(root, id);
    if (dir) {
      const snapshot = await commitWorkflowDir(dir, `decanter: live-mirror snapshot before refresh (${id})`, log);
      if (snapshot === "failed") {
        log.warn(`live mirror: no git safety net for ${id} — skipping the refresh so unpushed local edits survive; commit or fix git, then pull manually`);
        return;
      }
    }
    const { name, clobbered } = await pullWorkflow(mcp, root, id, { commitOnPull }, log);
    if (clobbered.length > 0) {
      notices.push(
        `n8n-decanter live mirror: the background refresh of "${name}" overwrote unpushed local changes in ` +
          `${clobbered.join(", ")} with the code from n8n. A structure edit triggers a full pull, not just a ` +
          `snapshot refresh. The previous content was safety-committed first — recover it with \`git show HEAD~1:<file>\` ` +
          `(or \`git log -p\` in the sync dir). Push local code edits before restructuring to avoid this.`,
      );
    }
    log.info(`mirrored "${name}" (${id})`);
  }

  function fire(id: string): void {
    const s = state.get(id);
    if (!s) return;
    if (s.running) {
      s.queued = true;
      return;
    }
    s.running = true;
    const p = (async () => {
      if (gitOk === undefined) gitOk = await gitCheck(root);
      if (!gitOk) {
        warnOnce("no-git", "no git in the sync dir — skipping the live mirror (git is its safety net; run `git init` and `pull` to refresh manually)");
        return;
      }
      try {
        await refresh(id);
      } catch (err) {
        log.warn(`live mirror of ${id} failed (${(err as Error).message.split("\n")[0]}) — the snapshot may be stale; \`pull ${id}\` to refresh`);
      }
    })().finally(() => {
      inFlight.delete(p);
      s.running = false;
      if (s.queued) {
        s.queued = false;
        fire(id);
      }
    });
    inFlight.add(p);
  }

  return {
    takeNotices(): string[] {
      if (notices.length === 0) return [];
      return notices.splice(0, notices.length);
    },

    schedule(id: string): void {
      if (!liveMirror) return;
      if (!tracked(id)) {
        warnOnce(`untracked:${id}`, `${id} isn't tracked locally — skipping the live mirror; run \`n8n-decanter pull ${id}\` to start mirroring it`);
        return;
      }
      const s = state.get(id) ?? { running: false, queued: false };
      state.set(id, s);
      clock.clearTimer(s.timer);
      s.timer = clock.setTimer(() => {
        s.timer = undefined;
        fire(id);
      }, debounceMs);
    },

    async drain(): Promise<void> {
      for (;;) {
        for (const [id, s] of state) {
          if (s.timer !== undefined) {
            clock.clearTimer(s.timer);
            s.timer = undefined;
            fire(id);
          }
        }
        if (inFlight.size === 0 && ![...state.values()].some((s) => s.timer !== undefined)) return;
        await Promise.all([...inFlight]);
      }
    },
  };
}
