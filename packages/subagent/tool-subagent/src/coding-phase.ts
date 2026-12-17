/** Model entry for the lead's serial, checked coding workflow. */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentActivationSpec } from '@deepseek-ai/dsh-subagent'

/**
 * Register the native entry on the designated fresh worker provider.
 * @param ctx - current tool scope.
 * @param provider - provider for each phase's isolated child.
 * @param resolve - apply the same preset, route and depth policy as ordinary delegation.
 * @returns the tool disposer for this provider registration.
 */
export function registerCodingPhase(
  ctx: Context, provider: string,
  resolve: (parent: Agent) => Pick<SubagentActivationSpec, 'agentOptions' | 'agentPreset' | 'maxDepth'>,
): () => void {
  return ctx.tools.register(defineTool({
    name: 'coding_phase',
    delegatesEffects: true,
    description: 'Handle small fixes directly unless the user requests phases. For complex Git fixes run one fresh worker per call. Start reproduce with objective, paths and a test command (1 fails, 0 passes). Then call only the returned next phase. Inspect the combined diff before reporting success.',
    parameters: {
      phase: { type: 'string', required: true, enum: ['reproduce', 'edit', 'verify'] },
      objective: { type: 'string', description: 'Reproduce only. Requirements and acceptance criteria.' },
      paths: { type: 'array', items: { type: 'string' }, description: 'Reproduce only. Exact repository-relative files the editor may modify.' },
      check: { type: 'string', description: 'Reproduce only. A single deterministic foreground Bash test command.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, const: 'coding-phase' },
          phase: { type: 'string', required: true },
          objective: { type: 'string', required: true },
          paths: { type: 'array', required: true, items: { type: 'string' } },
          check: { type: 'string', required: true },
          childId: { type: 'string', required: true },
          status: { type: 'string', required: true },
          next: { type: 'string', required: true },
          base: { type: 'string', required: true },
          revision: { type: 'string', required: true },
          changed: { type: 'array', required: true, items: { type: 'string' } },
          answer: { type: 'string', required: true },
          blocker: { type: 'string', required: true },
          checkout: { type: 'string', required: true },
          instruction: { type: 'integer', required: true },
          directory: { type: 'integer', required: true },
          policy: { type: 'string', required: true },
          checkCallId: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
          outcome: { type: 'string', required: true },
          duplicate: { type: 'boolean', required: true },
          blockerCode: { type: 'string', required: true },
          usage: {
            type: 'object', required: true, additionalProperties: false,
            properties: {
              calls: { type: 'integer', required: true }, tools: { type: 'integer', required: true },
              refused: { type: 'integer', required: true }, input: { type: 'integer', required: true },
              output: { type: 'integer', required: true }, cached: { type: 'integer', required: true },
              incomplete: { type: 'boolean', required: true },
            },
          },
          mutations: {
            type: 'array', required: true, items: {
              type: 'object', additionalProperties: false, properties: {
                path: { type: 'string', required: true }, callId: { type: 'string', required: true },
                before: { required: true, oneOf: [{ type: 'string' }, { type: 'null' }] },
                after: { type: 'string', required: true },
              },
            },
          },
          exitCode: { required: true, oneOf: [{ type: 'integer' }, { type: 'null' }] },
        },
      },
      render: (_args, receipt) => {
        const { phase, childId, status, next, changed, answer, blocker, outcome, exitCode, revision } = receipt
        return [{ type: 'text', text: JSON.stringify({ phase, childId, status, next, changed, answer, blocker, outcome, exitCode, revision }) }]
      },
      presentationMeta: (_args, receipt) => receipt,
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (exec.agent === undefined || exec.parent !== undefined) {
        throw new ToolContextUnavailableError('coding_phase requires a direct call from the lead')
      }
      return ctx.subagents.runCodingPhase({ ...args, ...resolve(exec.agent), parent: exec.agent, signal: exec.signal, provider })
    },
  }))
}
