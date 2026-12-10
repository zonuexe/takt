import { callMuse, type MuseCallOptions } from '../muse/index.js';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';
import type { AgentResponse } from '../../core/models/index.js';
import type { AgentSetup, Provider, ProviderAgent, ProviderCallOptions } from './types.js';

const log = createLogger('muse-provider');

function toMuseOptions(options: ProviderCallOptions, systemPrompt?: string): MuseCallOptions {
  if (options.allowedTools && options.allowedTools.length > 0) {
    log.info('Muse provider does not support allowedTools; ignoring');
  }
  if (options.maxTurns !== undefined) {
    log.info('Muse provider does not support maxTurns; ignoring');
  }
  if (options.outputSchema) {
    log.info('Muse provider does not support outputSchema; ignoring');
  }
  if (options.imageAttachments && options.imageAttachments.length > 0) {
    log.info('Muse provider does not support imageAttachments; ignoring');
  }
  if (options.sessionId) {
    // `muse acp` advertises loadSession=false: sessions cannot be resumed.
    log.info('Muse provider does not support session resume; starting a fresh session');
  }

  return {
    cwd: options.cwd,
    abortSignal: options.abortSignal,
    model: options.model,
    systemPrompt,
    permissionMode: options.permissionMode,
    internalAgentIsolation: options.internalAgentIsolation,
    onStream: options.onStream,
    onActivity: options.onActivity,
    childProcessEnv: options.childProcessEnv,
    preparedMcp: options.preparedMcp,
  };
}

export class MuseProvider implements Provider {
  readonly supportsStructuredOutput = false;
  readonly supportsNativeImageInput = false;
  // No MCP servers are passed to `muse acp` (session/new gets mcpServers: []);
  // declare no runtime MCP transports so workflow MCP assignments fail fast
  // instead of being silently dropped.
  readonly supportedMcpTransports: ReadonlySet<'stdio' | 'sse' | 'http'> = new Set();

  getRuntimeInstructions(_allowedTools?: string[]): string | null {
    return null;
  }

  keepsAllowedToolWithoutEdit(_tool: string): boolean {
    return true;
  }

  setup(config: AgentSetup): ProviderAgent {
    const { name, systemPrompt } = config;

    return {
      call: async (prompt: string, options: ProviderCallOptions): Promise<AgentResponse> => {
        try {
          return await callMuse(name, prompt, toMuseOptions(options, systemPrompt));
        } catch (error) {
          const message = `Muse provider call failed: ${getErrorMessage(error)}`;
          return {
            persona: name,
            status: 'error',
            content: message,
            error: message,
            timestamp: new Date(),
          };
        }
      },
    };
  }
}
