/** Expand a completed phase without changing the lead's draft, navigation or scroll position. */
import { useCallback, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, IconRefreshOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { CodingPhaseEvidence } from '@deepseek-ai/dsh-subagent/client'
import type { NS } from './locales.ts'
import css from './SubagentCatalog.module.css'

/** The Session binding owns admission and error reporting for the recovery prompt. */
export interface PhaseEvidenceActions {
  /** Request recovery of the current failed handoff, rejecting stale actions. */
  retryPhase: (receipt: CodingPhaseEvidence) => Promise<boolean>
}

/** The expanded worker row and session-scoped recovery action. */
export type PhaseEvidenceProps = PropsRuntime<'conversation.session.panel.activity.item.content'>
  & PropsLocale<typeof NS> & InjectFace<PhaseEvidenceActions>

/**
 * Present the observed test exit, revision, paths and blockers in the Session panel.
 * @param props - the selected worker and its lead's projection and prompt capability.
 * @returns the evidence drawer, or nothing if a new handoff already replaced it.
 */
export function PhaseEvidence({ itemId, t, useProjection, useSession, useAccess, retryPhase }: PhaseEvidenceProps) {
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const running = useSession(session => session.running)
  const allowed = useAccess('subagents/retryPhase')
  const phases = useProjection('codingPhases')
  const receipt = phases?.entries.find(entry => entry.childId === itemId)
  const onRetry = useCallback(() => {
    if (receipt === undefined) return
    setPending(true)
    setFailed(false)
    void retryPhase(receipt).then(
      (accepted) => { setFailed(!accepted) },
      // A rejected prompt has an unknown delivery outcome. Never replay automatically.
      () => { setFailed(true) },
    ).finally(() => { setPending(false) })
  }, [receipt, retryPhase])
  if (receipt === undefined) return null
  const current = phases?.entries.at(-1) === receipt
  const recovery = current ? phases.recovery : null
  const { usage, blockerCode } = receipt
  const retryable = blockerCode === 'worker' || blockerCode === 'check' || blockerCode === 'limit'
  return (
    <div className={css.evidence}>
      <strong>{receipt.objective}</strong>
      {receipt.answer && <span>{t('phase.report')} {receipt.answer}</span>}
      <span>{t('phase.revision')} <code>{receipt.revision.slice(0, 12)}</code></span>
      <span>{t('phase.files')} <code>{receipt.paths.join(', ')}</code></span>
      <span>{t('phase.changed')} <code>{receipt.changed.join(', ') || '—'}</code></span>
      <span>{t('phase.check')} <code>{receipt.check}</code></span>
      {receipt.exitCode !== null && <span>{t('phase.exit', { code: receipt.exitCode })}</span>}
      <span>{t('phase.usage', { calls: usage.calls, tools: usage.tools, refused: usage.refused })}</span>
      {blockerCode === 'worker' && receipt.blocker && <span className={css.blocker}>{receipt.blocker}</span>}
      {blockerCode === 'check' && <span className={css.blocker}>{t('phase.checkBlocked')}</span>}
      {blockerCode !== 'none' && blockerCode !== 'check' && blockerCode !== 'worker' && blockerCode !== recovery
        && <span className={css.blocker}>{t(`phase.${blockerCode}`)}</span>}
      {recovery && <span role="status">{t(`phase.${recovery}`)}</span>}
      {failed && <span role="alert" className={css.blocker}>{t('phase.failure')}</span>}
      {allowed && current && retryable && !recovery && receipt.status === 'blocked' && (
        <Button variant="outline" size="sm" disabled={running || pending} onClick={onRetry}>
          <IconRefreshOutlineRegular size={14} />{t('retry')}
        </Button>
      )}
    </div>
  )
}
