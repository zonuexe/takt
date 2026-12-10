import { USAGE_MISSING_REASONS } from '../../core/logging/contracts.js';
import type { AgentResponse, ProviderUsageSnapshot } from '../../core/models/index.js';
import { AGENT_FAILURE_CATEGORIES, type AgentFailureCategory } from '../../shared/types/agent-failure.js';
import { createLogger, getErrorMessage } from '../../shared/utils/index.js';
import { buildRateLimitedResponseFields, containsRateLimitError } from '../rate-limit/detection.js';
import { runMuseAcpPrompt } from './acp.js';
import { createExecError, spawnMuseAcp, type MuseExecError } from './process.js';
import type { MuseCallOptions } from './types.js';

export type { MuseCallOptions } from './types.js';

const log = createLogger('muse-client');

const MUSE_ABORTED_MESSAGE = 'Muse execution aborted';
const MUSE_ERROR_DETAIL_MAX_LENGTH = 400;
function buildPrompt(prompt: string, systemPrompt?: string): string {
  if (!systemPrompt) {
    return prompt;
  }
  return `${systemPrompt}\n\n${prompt}`;
}

function buildArgs(options: MuseCallOptions): string[] {
  const args = ['acp'];
  if (options.model) {
    args.push('--model', options.model);
  }
  // `muse acp` never asks for approval for these tools under its own rules, so the prompt alone
  // does not keep a readonly step from writing. The flags remove the tools instead.
  if (options.permissionMode === 'readonly') {
    args.push('--disable-write', '--disable-shell');
  }
  return args;
}

// Keep the tail of stderr: the final lines carry the failure reason.
function trimDetail(value: string | undefined): string {
  const normalized = (value ?? '').trim();
  if (!normalized) {
    return '';
  }
  return normalized.length > MUSE_ERROR_DETAIL_MAX_LENGTH
    ? `...${normalized.slice(-MUSE_ERROR_DETAIL_MAX_LENGTH)}`
    : normalized;
}

// `muse acp` is not logged in when no saved login and no META_API_KEY exist.
// The exact wording is not guaranteed, so match conservatively against the
// JSON-RPC error text and stderr only (never the agent's answer). The
// `authenticate` method ('muse-login') is an interactive device-code flow and
// is deliberately not driven from a workflow run.
const MUSE_AUTH_ERROR_KINDS = new Set(['auth_required', 'unauthenticated']);
const MUSE_AUTH_PATTERNS = [
  /auth(?:entication)? required/i,
  /not (?:logged|signed) in/i,
  /please (?:log|sign) in/i,
  /\bmuse login\b/i,
];

function isAuthenticationError(error: MuseExecError): boolean {
  if (error.errorKind !== undefined && MUSE_AUTH_ERROR_KINDS.has(error.errorKind)) {
    return true;
  }
  // JSON-RPC -32000 is the generic server error range Muse could use for auth.
  const text = `${error.message}\n${error.stderr ?? ''}`;
  return MUSE_AUTH_PATTERNS.some((pattern) => pattern.test(text));
}

function isRateLimitFailure(_error: MuseExecError, combined: string): boolean {
  return containsRateLimitError(combined);
}

function classifyExecutionError(error: MuseExecError, options: MuseCallOptions): string {
  if (options.abortSignal?.aborted || error.name === 'AbortError') {
    return MUSE_ABORTED_MESSAGE;
  }

  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return 'Muse CLI output exceeded buffer limit';
  }

  if (error.code === 'ENOENT') {
    return 'muse binary not found. Install Muse Code and ensure `muse` is in PATH, or set TAKT_MUSE_CLI_PATH.';
  }

  if (isAuthenticationError(error)) {
    return 'Muse CLI authentication failed. Log in with `muse` or set META_API_KEY.';
  }

  // A numeric code only ever means "the muse process exited with this code",
  // so the generic error.message would just repeat the code — only the stderr
  // tail carries extra detail worth appending.
  if (typeof error.code === 'number') {
    const detail = trimDetail(error.stderr);
    return detail
      ? `Muse CLI exited with code ${error.code}: ${detail}`
      : `Muse CLI exited with code ${error.code}`;
  }

  return getErrorMessage(error);
}

function usageMissingSnapshot(): ProviderUsageSnapshot {
  return { usageMissing: true, reason: USAGE_MISSING_REASONS.NOT_AVAILABLE };
}

function emitResult(
  options: MuseCallOptions,
  result: string,
  success: boolean,
  error: string | undefined,
  sessionId: string | undefined,
  failureCategory?: AgentFailureCategory,
  partialOutput?: string,
): void {
  options.onStream?.({
    type: 'result',
    data: {
      result,
      success,
      error,
      sessionId: sessionId ?? '',
      failureCategory,
      ...(partialOutput === undefined ? {} : { partialOutput }),
    },
  });
}

export class MuseClient {
  async call(agentType: string, prompt: string, options: MuseCallOptions): Promise<AgentResponse> {
    try {
      const args = buildArgs(options);

      options.onActivity?.({ kind: 'attempt_started' });
      const proc = spawnMuseAcp(args, options);
      const outcome = await runMuseAcpPrompt(proc, buildPrompt(prompt, options.systemPrompt), options);
      const { sessionId, providerUsage } = outcome;
      const content = outcome.content.trim();

      if (outcome.stopReason === 'cancelled' || options.abortSignal?.aborted) {
        throw createExecError(MUSE_ABORTED_MESSAGE, {
          name: 'AbortError',
          sessionId,
          ...(content.length === 0 ? {} : { partialOutput: content }),
        });
      }
      // A turn that ends with a tool call has an empty answer, not an unreadable output: the session
      // continues (empty continuation) instead of a fresh session repeating the tools' side effects.
      const endedAfterToolCall = outcome.calledTool && outcome.stopReason === 'end_turn';
      if (content.length === 0 && !endedAfterToolCall) {
        const emptyError = outcome.stopReason === 'end_turn'
          ? 'muse returned empty output'
          : `muse returned empty output (stop reason: ${outcome.stopReason})`;
        emitResult(options, '', false, emptyError, sessionId);
        return {
          persona: agentType,
          status: 'error',
          content: emptyError,
          error: emptyError,
          timestamp: new Date(),
          sessionId,
          providerUsage,
        };
      }

      // A turn that stopped for a reason other than `end_turn` (`max_tokens`,
      // `max_turn_requests`, `refusal`) produced incomplete output; the
      // partial text is kept in content but must not reach the judge as a
      // completed step. `cancelled` is handled above.
      if (outcome.stopReason !== 'end_turn') {
        const stopError = `muse returned incomplete output (stop reason: ${outcome.stopReason})`;
        emitResult(options, content, false, stopError, sessionId, AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR, content);
        return {
          persona: agentType,
          status: 'error',
          content,
          partialOutput: content,
          error: stopError,
          failureCategory: AGENT_FAILURE_CATEGORIES.PROVIDER_ERROR,
          timestamp: new Date(),
          sessionId,
          providerUsage,
        };
      }

      emitResult(options, content, true, undefined, sessionId);

      return {
        persona: agentType,
        status: 'done',
        content,
        timestamp: new Date(),
        sessionId,
        providerUsage,
      };
    } catch (rawError) {
      const error = rawError as MuseExecError;
      // `runMuseAcpPrompt` attaches the session resolved mid-call (from
      // session/new) to the thrown error, so a failed turn can still be
      // resumed or inspected.
      const sessionId = error.sessionId ?? options.sessionId;
      const combined = `${error.stderr ?? ''}\n${getErrorMessage(error)}`;
      const aborted = options.abortSignal?.aborted || error.name === 'AbortError';
      if (!aborted && isRateLimitFailure(error, combined)) {
        const rateLimitedFields = buildRateLimitedResponseFields('muse', 'error_text', trimDetail(combined));
        emitResult(options, '', false, rateLimitedFields.error, sessionId);
        return {
          persona: agentType,
          timestamp: new Date(),
          sessionId,
          providerUsage: usageMissingSnapshot(),
          ...rateLimitedFields,
        };
      }
      const message = classifyExecutionError(error, options);
      const { partialOutput } = error;
      emitResult(options, partialOutput ?? '', false, message, sessionId, undefined, partialOutput);
      return {
        persona: agentType,
        status: 'error',
        content: message,
        error: message,
        timestamp: new Date(),
        sessionId,
        providerUsage: usageMissingSnapshot(),
        ...(partialOutput === undefined ? {} : { partialOutput }),
      };
    } finally {
      try {
        await options.preparedMcp?.dispose?.();
      } catch (error) {
        log.debug('Failed to clean up Muse MCP material', { error: getErrorMessage(error) });
      }
    }
  }
}

const defaultClient = new MuseClient();

export async function callMuse(
  agentType: string,
  prompt: string,
  options: MuseCallOptions,
): Promise<AgentResponse> {
  return defaultClient.call(agentType, prompt, options);
}
