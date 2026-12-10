import { execFileSync, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createLogger, getErrorMessage, guardChildProcessStreams, spawnManagedProcess } from '../../shared/utils/index.js';
import { pickNestedObservabilityEnv } from '../../shared/telemetry/index.js';
import type { MuseCallOptions } from './types.js';

const log = createLogger('muse-process');

// Matches the grace window the managed process gives the leader group
// between SIGTERM and SIGKILL.
const DESCENDANT_KILL_GRACE_MS = 250;
const DESCENDANT_SCAN_TIMEOUT_MS = 5_000;
const DESCENDANT_SNAPSHOT_INTERVAL_MS = 500;
// Shorter than the steady-state interval so late spawns still get detected
// inside the leader's dying grace, but still throttled — a synchronous `ps`
// scan on every stderr chunk could starve the event loop and delay the
// scheduled SIGKILLs themselves.
const DESCENDANT_SHUTDOWN_SCAN_INTERVAL_MS = 100;

const MUSE_COMMAND = 'muse';
const MUSE_CLI_PATH_ENV = 'TAKT_MUSE_CLI_PATH';

function resolveMuseCommand(options: MuseCallOptions): string {
  const fromEnv = process.env[MUSE_CLI_PATH_ENV];
  return options.museCliPath ?? (fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : MUSE_COMMAND);
}
const MUSE_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const MUSE_ENV_ALLOWLIST = [
  'ALL_PROXY',
  'APPDATA',
  'CI',
  'CURSOR_CONFIG_DIR',
  'GH_CONFIG_DIR',
  'GLAB_CONFIG_DIR',
  'GRADLE_USER_HOME',
  'HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'JAVA_TOOL_OPTIONS',
  'LANG',
  'LC_ALL',
  'LOCALAPPDATA',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'PATH',
  'Path',
  'SHELL',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'SystemRoot',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'USERPROFILE',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'all_proxy',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'npm_config_cache',
  'META_API_KEY',
];

// Muse's own configuration and login live under HOME / XDG_CONFIG_HOME (both
// allowlisted above); every MUSE_* variable is forwarded as well. Values are
// never logged.
const MUSE_ENV_PREFIX = 'MUSE_';

export type MuseExecError = Error & {
  code?: string | number;
  /** Reserved for a structured JSON-RPC error kind; Muse sets none today. */
  errorKind?: string;
  /** Session resolved during the call; lets error paths report it for resume. */
  sessionId?: string;
  stderr?: string;
  signal?: NodeJS.Signals | null;
  partialOutput?: string;
};

export interface MuseProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface MuseAcpProcess {
  readonly child: ChildProcess;
  /**
   * Settles when the child exits. Resolves with the exit info on `exit` or
   * `close`, whichever comes first (`close` also waits for stdio to drain,
   * which a pipe-holding descendant can stall); rejects when spawning the
   * process or one of its stdio streams fails.
   */
  readonly exited: Promise<MuseProcessExit>;
  stderrText(): string;
  stderrOverflowed(): boolean;
  /**
   * Exit info once the leader process dies — set on `exit` or `close`,
   * whichever arrives first.
   */
  exitInfo(): MuseProcessExit | undefined;
  /**
   * Refresh the recorded detached-descendant process groups. Must be called
   * while the leader is alive; throttled internally.
   */
  refreshDescendants(): void;
  terminate(): void;
}

function buildEnv(
  childProcessEnv: Readonly<Record<string, string>> | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of MUSE_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key.startsWith(MUSE_ENV_PREFIX)) {
      env[key] = value;
    }
  }
  Object.assign(env, pickNestedObservabilityEnv(childProcessEnv));
  return env;
}

export function createExecError(
  message: string,
  params: {
    code?: string | number;
    errorKind?: string;
    sessionId?: string;
    stderr?: string;
    signal?: NodeJS.Signals | null;
  partialOutput?: string;
    name?: string;
  } = {},
): MuseExecError {
  const error = new Error(message) as MuseExecError;
  if (params.name) {
    error.name = params.name;
  }
  error.code = params.code;
  error.errorKind = params.errorKind;
  error.sessionId = params.sessionId;
  error.stderr = params.stderr;
  error.signal = params.signal;
  error.partialOutput = params.partialOutput;
  return error;
}

export function buildCloseErrorMessage(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal !== null) {
    return `muse terminated by signal ${signal}`;
  }
  if (code !== null) {
    return `muse exited with code ${code}`;
  }
  return 'muse closed without exit code or signal';
}

// ESRCH means the group is already gone. EPERM can surface when a descendant
// was reparented mid-sweep or drops privileges; the callers treat signaling as
// best-effort, so non-ESRCH failures are logged rather than thrown — a throw
// here would mask the termination result or surface as an uncaught exception.
function signalProcessGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      log.debug('Muse descendant process group signal failed', {
        pgid,
        signal,
        error: getErrorMessage(error),
      });
    }
  }
}

// Muse's exec tool runs commands via setsid: they stay direct children of
// the muse process but lead their own sessions and process groups, so the
// leader's process-group signal cannot reach them. The descendant list must
// be collected BEFORE the leader dies — afterwards the survivors are
// reparented (to /init) and the ancestry is gone. Each descendant process
// group then gets its own SIGTERM → grace → SIGKILL, mirroring the managed
// termination cadence.
function collectDescendantProcessGroups(rootPid: number): Set<number> {
  const groups = new Set<number>();
  try {
    const output = execFileSync('ps', ['-eo', 'pid=,ppid=,pgid='], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: DESCENDANT_SCAN_TIMEOUT_MS,
    });
    const childrenByParent = new Map<number, number[]>();
    const pgidByPid = new Map<number, number>();
    for (const line of output.split('\n')) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 3) {
        continue;
      }
      const [pid, ppid, pgid] = fields.map(Number) as [number, number, number];
      if (Number.isNaN(pid) || Number.isNaN(ppid) || Number.isNaN(pgid)) {
        continue;
      }
      pgidByPid.set(pid, pgid);
      const siblings = childrenByParent.get(ppid);
      if (siblings === undefined) {
        childrenByParent.set(ppid, [pid]);
      } else {
        siblings.push(pid);
      }
    }
    const queue = [rootPid];
    while (queue.length > 0) {
      const parent = queue.shift()!;
      for (const pid of childrenByParent.get(parent) ?? []) {
        const pgid = pgidByPid.get(pid);
        if (pgid !== undefined) {
          groups.add(pgid);
        }
        queue.push(pid);
      }
    }
  } catch {
    // ps unavailable (or mocked): the leader-group kill still applies.
  }
  return groups;
}

// `muse acp` keeps stdout for JSON-RPC protocol frames and stderr for
// diagnostics. Stderr is still collected with the same bound as print mode so
// a chatty process cannot exhaust memory; stdout needs no byte bound here
// because the SDK consumes it incrementally and rejects oversized frames.
// The agent execs tool commands and MCP servers below the leader, so
// termination goes through the managed-process machinery — process-group
// kill on POSIX, `taskkill /T` on Windows — plus a descendant sweep on POSIX
// for the setsid'd exec commands that escape the leader's group.
export function spawnMuseAcp(args: string[], options: MuseCallOptions): MuseAcpProcess {
  // The managed process gets no abort signal: its listener would kill the
  // leader's group before `terminate()` can collect the detached descendant
  // groups. Abort is funnelled through `terminate()` by the ACP runner.
  options.abortSignal?.throwIfAborted();
  const managed = spawnManagedProcess(
    resolveMuseCommand(options),
    args,
    {
      cwd: options.cwd,
      env: buildEnv(options.childProcessEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
    },
    undefined,
  );
  const child = managed.child;

  let stderr = '';
  let stderrBytes = 0;
  let stderrOverflowed = false;
  let exit: MuseProcessExit | undefined;

  // Detached descendants must be discovered while the leader is alive —
  // once it dies they are reparented and their PPID chain no longer roots at
  // the leader, so a scan taken afterwards cannot find them. Refresh the
  // recorded groups on stdio activity (when setsid'd exec children are being
  // spawned), throttled to bound the synchronous `ps` scans, and stop once
  // the leader's exit is observed.
  let terminateRequested = false;
  // Union, never replace: an intermediate process can die while the leader
  // is still alive, reparenting its descendants out of reach of later scans.
  // Groups recorded earlier stay signaled even after a fresh scan loses them.
  const recordedDescendantGroups = new Set<number>();
  let lastDescendantScanAt = 0;
  // A throttled shutdown scan must not be the last word: the stderr chunk it
  // skipped may have accompanied the final spawn before the leader dies, so
  // reserve the next scan slot the interval would have allowed anyway. The
  // interval is a minimum spacing, not a scheduled guarantee — without this
  // a spawn inside the window followed by quiet stderr is never seen.
  let deferredShutdownScan: NodeJS.Timeout | undefined;
  const refreshDescendantSnapshot = (): void => {
    if (process.platform === 'win32' || child.pid === undefined || exit !== undefined) {
      return;
    }
    const now = Date.now();
    const scanInterval = terminateRequested
      ? DESCENDANT_SHUTDOWN_SCAN_INTERVAL_MS
      : DESCENDANT_SNAPSHOT_INTERVAL_MS;
    const elapsed = now - lastDescendantScanAt;
    if (elapsed < scanInterval) {
      if (terminateRequested && deferredShutdownScan === undefined) {
        deferredShutdownScan = setTimeout(() => {
          deferredShutdownScan = undefined;
          refreshDescendantSnapshot();
        }, scanInterval - elapsed);
        deferredShutdownScan.unref();
      }
      return;
    }
    if (deferredShutdownScan !== undefined) {
      clearTimeout(deferredShutdownScan);
      deferredShutdownScan = undefined;
    }
    lastDescendantScanAt = now;
    for (const pgid of collectDescendantProcessGroups(child.pid)) {
      if (recordedDescendantGroups.has(pgid)) {
        continue;
      }
      recordedDescendantGroups.add(pgid);
      // A group first seen after termination started still needs the
      // SIGTERM → grace → SIGKILL cadence — the terminate() snapshot was
      // already frozen before this scan ran.
      if (terminateRequested) {
        signalProcessGroup(pgid, 'SIGTERM');
        void delay(DESCENDANT_KILL_GRACE_MS)
          .then(() => signalProcessGroup(pgid, 'SIGKILL'))
          .catch(() => {});
      }
    }
  };
  child.stderr?.on('data', refreshDescendantSnapshot);

  const terminate = (): void => {
    if (terminateRequested) return;
    terminateRequested = true;
    // On POSIX, sweep the detached (setsid'd) descendant groups first —
    // groups recorded while the leader lived plus a fresh scan in case it
    // still lives. Windows' taskkill /T already follows the whole tree.
    const descendantGroups = new Set(recordedDescendantGroups);
    if (process.platform !== 'win32' && child.pid !== undefined) {
      for (const pgid of collectDescendantProcessGroups(child.pid)) {
        descendantGroups.add(pgid);
      }
    }
    for (const pgid of descendantGroups) {
      signalProcessGroup(pgid, 'SIGTERM');
    }
    // Schedule the descendant SIGKILL independently — managed.terminate()
    // waits on `close`, which a pipe-holding descendant could otherwise
    // stall past the kill deadline.
    if (descendantGroups.size > 0) {
      void delay(DESCENDANT_KILL_GRACE_MS).then(() => {
        for (const pgid of descendantGroups) {
          signalProcessGroup(pgid, 'SIGKILL');
        }
      }).catch((error: unknown) => {
        log.debug('Muse descendant SIGKILL sweep failed', { error: getErrorMessage(error) });
      });
    }
    void managed.terminate().catch((error: unknown) => {
      log.debug('Muse process termination failed', { error: getErrorMessage(error) });
    });
  };

  child.stderr?.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf-8');
    stderrBytes += Buffer.byteLength(text);
    if (stderrBytes > MUSE_MAX_BUFFER_BYTES) {
      stderrOverflowed = true;
      terminate();
      return;
    }
    stderr += text;
  });

  const recordExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    exit ??= { code, signal };
  };
  child.once('exit', recordExit);
  child.once('close', recordExit);

  const exited = new Promise<MuseProcessExit>((resolve, reject) => {
    // `close` waits for stdio to drain, which a descendant still holding the
    // pipes can stall indefinitely after the leader is gone. `exit` fires as
    // soon as the leader dies, so resolving on either unblocks the caller;
    // the first event wins.
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      resolve({ code, signal });
    });
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      resolve({ code, signal });
    });

    guardChildProcessStreams(child, (error, source) => {
      if (source === 'process') {
        reject(createExecError(error.message, {
          code: (error as NodeJS.ErrnoException).code,
          stderr,
        }));
        return;
      }
      reject(createExecError(`muse ${source} stream error: ${error.message}`, { stderr }));
      terminate();
    });
  });
  // The caller always races `exited`, but a late rejection after the turn has
  // already settled must not surface as an unhandled rejection.
  exited.catch(() => {});

  return {
    child,
    exited,
    stderrText: () => stderr,
    stderrOverflowed: () => stderrOverflowed,
    exitInfo: () => exit,
    refreshDescendants: refreshDescendantSnapshot,
    terminate,
  };
}
