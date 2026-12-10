import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callMuse } from '../infra/muse/client.js';
import type { MuseCallOptions } from '../infra/muse/types.js';
import type { StreamEvent } from '../shared/types/provider.js';

// Runs the real client against a stand-in `muse acp` child process.
const FAKE_MUSE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-muse-acp.mjs');

const ENV_KEYS = [
  'TAKT_MUSE_CLI_PATH',
  'MUSE_FAKE_SCENARIO',
  'MUSE_FAKE_LOG',
  'MUSE_FAKE_TOOL_KIND',
  'MUSE_FAKE_PID_FILE',
] as const;

interface LogEntry {
  argv?: string[];
  env?: string[];
  method?: string;
  params?: Record<string, unknown>;
}

describe('callMuse against a stand-in muse acp server', () => {
  let dir: string;
  let logFile: string;
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of ENV_KEYS) saved.set(key, process.env[key]);
    dir = mkdtempSync(join(tmpdir(), 'takt-muse-test-'));
    logFile = join(dir, 'log.ndjson');
    process.env.TAKT_MUSE_CLI_PATH = FAKE_MUSE;
    process.env.MUSE_FAKE_LOG = logFile;
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  function log(): LogEntry[] {
    if (!existsSync(logFile)) return [];
    return readFileSync(logFile, 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as LogEntry);
  }

  function opts(extra: Partial<MuseCallOptions> = {}): MuseCallOptions {
    return { cwd: dir, ...extra };
  }

  it('Given a text turn, When called, Then returns the text, usage and session, and streams events', async () => {
    const events: StreamEvent[] = [];
    const activity = vi.fn();

    const result = await callMuse('coder', 'Reply with OK', opts({
      model: 'muse-ember-1.1',
      systemPrompt: 'SYS',
      onStream: (event) => events.push(event),
      onActivity: activity,
    }));

    expect(result.status).toBe('done');
    expect(result.content).toBe('OK');
    expect(result.sessionId).toBe('sess-1');
    expect(result.providerUsage).toMatchObject({ inputTokens: 20, outputTokens: 10, totalTokens: 30, usageMissing: false });
    expect(activity).toHaveBeenCalledWith({ kind: 'attempt_started' });
    expect(events.map((e) => e.type)).toEqual(['init', 'text', 'result']);

    const entries = log();
    expect(entries[0]?.argv).toEqual(['acp', '--model', 'muse-ember-1.1']);
    const init = entries.find((e) => e.method === 'initialize');
    expect(init?.params).toMatchObject({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    expect(entries.find((e) => e.method === 'session/new')?.params).toMatchObject({ cwd: dir, mcpServers: [] });
    expect(entries.find((e) => e.method === 'session/set_mode')?.params).toMatchObject({ modeId: 'promptUnmatched' });
    expect(entries.find((e) => e.method === 'session/prompt')?.params).toMatchObject({
      prompt: [{ type: 'text', text: 'SYS\n\nReply with OK' }],
    });
  });

  it('Given no model, When called, Then --model is omitted and a resumable sessionId is ignored (fresh session)', async () => {
    const result = await callMuse('coder', 'hi', opts({ sessionId: 'old' }));

    expect(result.status).toBe('done');
    const entries = log();
    expect(entries[0]?.argv).toEqual(['acp']);
    expect(entries.some((e) => e.method === 'session/load')).toBe(false);
  });

  it.each([
    ['readonly', ['acp', '--disable-write', '--disable-shell']],
    ['edit', ['acp']],
    ['full', ['acp']],
  ] as const)('Given permissionMode %s, When spawned, Then the tool-removing flags match', async (permissionMode, argv) => {
    const result = await callMuse('coder', 'hi', opts({ permissionMode }));

    expect(result.status).toBe('done');
    expect(log()[0]?.argv).toEqual(argv);
  });

  it('Given a parent environment, When spawned, Then MUSE_*/META_API_KEY pass through and unrelated secrets do not', async () => {
    process.env.META_API_KEY = 'x';
    process.env.TAKT_TEST_UNRELATED_SECRET = 'y';
    try {
      await callMuse('coder', 'hi', opts());
    } finally {
      delete process.env.META_API_KEY;
      delete process.env.TAKT_TEST_UNRELATED_SECRET;
    }
    const env = log()[0]?.env ?? [];
    expect(env).toContain('META_API_KEY');
    expect(env).toContain('MUSE_FAKE_LOG');
    expect(env).not.toContain('TAKT_TEST_UNRELATED_SECRET');
  });

  describe('permission requests are answered by TAKT policy', () => {
    async function answer(permissionMode: MuseCallOptions['permissionMode'], kind: string): Promise<string> {
      process.env.MUSE_FAKE_SCENARIO = 'permission';
      process.env.MUSE_FAKE_TOOL_KIND = kind;
      const result = await callMuse('coder', 'go', opts({ permissionMode }));
      expect(result.status).toBe('done');
      return result.content;
    }

    it('Given readonly, When Muse asks permission, Then a reject option is selected, never allow', async () => {
      for (const kind of ['execute', 'edit', 'read', 'other']) {
        expect(await answer('readonly', kind)).toBe('selected:reject-once');
      }
    });

    it('Given full, When Muse asks permission, Then allow_once (not allow_always) is selected', async () => {
      expect(await answer('full', 'execute')).toBe('selected:allow-once');
    });

    it('Given edit, When Muse asks permission, Then every request is rejected, as with devin', async () => {
      for (const kind of ['execute', 'edit', 'read', 'delete', 'other']) {
        expect(await answer('edit', kind)).toBe('selected:reject-once');
      }
    });

    it('Given no permission mode, When Muse asks for execution, Then it is rejected', async () => {
      expect(await answer(undefined, 'execute')).toBe('selected:reject-once');
    });
  });

  it('Given stopReason max_tokens, When called, Then reports an incomplete-output error with the partial text', async () => {
    process.env.MUSE_FAKE_SCENARIO = 'max-tokens';
    const result = await callMuse('coder', 'go', opts());

    expect(result.status).toBe('error');
    expect(result.error).toContain('incomplete output');
    expect(result.partialOutput).toBe('OK');
  });

  it('Given an authentication-required error, When called, Then reports a login hint', async () => {
    process.env.MUSE_FAKE_SCENARIO = 'auth-error';
    const result = await callMuse('coder', 'go', opts());

    expect(result.status).toBe('error');
    expect(result.error).toContain('authentication failed');
    expect(result.error).toContain('META_API_KEY');
  });

  it('Given a missing binary, When called, Then reports how to install or point to it', async () => {
    process.env.TAKT_MUSE_CLI_PATH = join(dir, 'no-such-muse');
    const result = await callMuse('coder', 'go', opts());

    expect(result.status).toBe('error');
    expect(result.error).toContain('TAKT_MUSE_CLI_PATH');
  });

  it('Given an abort mid-prompt, When the signal fires, Then the call ends as aborted and the child is killed', async () => {
    process.env.MUSE_FAKE_SCENARIO = 'hang';
    const pidFile = join(dir, 'pid');
    process.env.MUSE_FAKE_PID_FILE = pidFile;
    const controller = new AbortController();

    const pending = callMuse('coder', 'go', opts({ abortSignal: controller.signal }));
    for (let i = 0; i < 200 && !existsSync(pidFile); i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const pid = Number(readFileSync(pidFile, 'utf-8'));
    // let the prompt request reach the child before aborting
    await new Promise((resolve) => setTimeout(resolve, 300));
    controller.abort();
    const result = await pending;

    expect(result.status).toBe('error');
    expect(result.error).toContain('aborted');
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
  });
});
