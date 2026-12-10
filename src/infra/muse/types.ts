import type { PermissionMode } from '../../core/models/index.js';
import type { ProviderActivityCallback, StreamCallback } from '../../shared/types/provider.js';
import type { InternalAgentIsolation } from '../../shared/types/provider.js';

export interface MuseCallOptions {
  cwd: string;
  abortSignal?: AbortSignal;
  sessionId?: string;
  model?: string;
  systemPrompt?: string;
  permissionMode?: PermissionMode;
  internalAgentIsolation?: InternalAgentIsolation;
  onStream?: StreamCallback;
  onActivity?: ProviderActivityCallback;
  /** Explicit CLI path; defaults to TAKT_MUSE_CLI_PATH, then `muse` on PATH. */
  museCliPath?: string;
  childProcessEnv?: Readonly<Record<string, string>>;
  /** Provider-prepared MCP material (issue #1137). */
  preparedMcp?: import('../providers/mcp/types.js').PreparedProviderMcp;
}
