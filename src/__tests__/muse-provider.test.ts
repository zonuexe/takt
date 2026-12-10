import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockCallMuse } = vi.hoisted(() => ({
  mockCallMuse: vi.fn(),
}));

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../infra/muse/index.js', () => ({
  callMuse: mockCallMuse,
}));

vi.mock('../shared/utils/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../shared/utils/index.js')>();
  return {
    ...actual,
    createLogger: vi.fn(() => mockLogger),
  };
});

import { MuseProvider } from '../infra/providers/muse.js';
import { ProviderRegistry } from '../infra/providers/index.js';

function doneResponse(persona: string) {
  return {
    persona,
    status: 'done' as const,
    content: 'ok',
    timestamp: new Date(),
  };
}

describe('MuseProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('Given Muse provider, When inspected, Then structured output and native image input are disabled and no MCP transports are declared', () => {
    const provider = new MuseProvider();
    expect(provider.supportsStructuredOutput).toBe(false);
    expect(provider.supportsNativeImageInput).toBe(false);
    expect(provider.supportedMcpTransports).toBeDefined();
    expect(provider.supportedMcpTransports?.size).toBe(0);
  });

  it('Given resolved CLI path, When agent is called, Then passes cwd/model/permission to callMuse', async () => {
    mockCallMuse.mockResolvedValue(doneResponse('coder'));

    const provider = new MuseProvider();
    const agent = provider.setup({ name: 'coder' });
    const onActivity = vi.fn();

    await agent.call('implement', {
      cwd: '/tmp/work',
      model: 'muse-ember-1.1',
            permissionMode: 'full',
      onActivity,
    });

    expect(mockCallMuse).toHaveBeenCalledWith(
      'coder',
      'implement',
      expect.objectContaining({
        cwd: '/tmp/work',
        model: 'muse-ember-1.1',
                permissionMode: 'full',
        onActivity,
      }),
    );
  });

  it('Given system prompt, When agent is called, Then forwards it through Muse call options', async () => {
    mockCallMuse.mockResolvedValue(doneResponse('reviewer'));

    const provider = new MuseProvider();
    const agent = provider.setup({
      name: 'reviewer',
      systemPrompt: 'You are a strict reviewer.',
    });

    await agent.call('review this', {
      cwd: '/tmp/work',
    });

    expect(mockCallMuse).toHaveBeenCalledWith(
      'reviewer',
      'review this',
      expect.objectContaining({
        cwd: '/tmp/work',
        systemPrompt: 'You are a strict reviewer.',
      }),
    );
  });

  it('Given strict-readonly isolation, When agent is called, Then forwards it to callMuse', async () => {
    mockCallMuse.mockResolvedValue(doneResponse('verifier'));

    const provider = new MuseProvider();
    const agent = provider.setup({ name: 'verifier' });

    await agent.call('inspect', {
      cwd: '/tmp/work',
      permissionMode: 'readonly',
      internalAgentIsolation: 'strict-readonly',
    });

    expect(mockCallMuse).toHaveBeenCalledWith(
      'verifier',
      'inspect',
      expect.objectContaining({
        permissionMode: 'readonly',
        internalAgentIsolation: 'strict-readonly',
      }),
    );
  });

  it('Given unsupported provider options, When agent is called, Then does not pass them to callMuse', async () => {
    mockCallMuse.mockResolvedValue(doneResponse('coder'));

    const provider = new MuseProvider();
    const agent = provider.setup({ name: 'coder' });

    await agent.call('implement', {
      cwd: '/tmp/work',
      allowedTools: ['Read', 'Write'],
      mcpServers: {
        docs: {
          type: 'stdio',
          command: 'docs-mcp',
        },
      },
      maxTurns: 5,
      outputSchema: { type: 'object' },
      imageAttachments: [{ placeholder: '[Image #1]', path: '/tmp/image-1.png' }],
      permissionMode: 'edit',
    });

    const options = mockCallMuse.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(options.allowedTools).toBeUndefined();
    expect(options.mcpServers).toBeUndefined();
    expect(options.maxTurns).toBeUndefined();
    expect(options.outputSchema).toBeUndefined();
    expect(options.imageAttachments).toBeUndefined();
    expect(options.permissionMode).toBe('edit');
    expect(mockLogger.info).toHaveBeenCalled();
  });

  it('Given a resumable session ID, When agent is called, Then it is not forwarded because muse acp cannot resume', async () => {
    mockCallMuse.mockResolvedValue(doneResponse('coder'));

    const provider = new MuseProvider();
    const agent = provider.setup({ name: 'coder' });

    await agent.call('implement', { cwd: '/tmp/work', sessionId: 'old-session' });

    const options = mockCallMuse.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(options.sessionId).toBeUndefined();
  });

  it('Given callMuse throws, When agent is called, Then returns an error response instead of throwing', async () => {
    mockCallMuse.mockRejectedValue(new Error('boom'));

    const provider = new MuseProvider();
    const result = await provider.setup({ name: 'coder' }).call('implement', { cwd: '/tmp/work' });

    expect(result.status).toBe('error');
    expect(result.error).toContain('boom');
  });
});

describe('ProviderRegistry with Muse', () => {
  it('Given provider registry, When retrieving muse, Then returns MuseProvider', () => {
    ProviderRegistry.resetInstance();
    const registry = ProviderRegistry.getInstance();
    const provider = registry.get('muse');

    expect(provider).toBeDefined();
    expect(provider).toBeInstanceOf(MuseProvider);
  });
});
