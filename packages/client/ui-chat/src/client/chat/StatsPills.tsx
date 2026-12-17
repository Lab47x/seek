/** Composer activity and usage read independent whole-Session projections. */

import { memo, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { IconDatabaseOutlineRegular, IconGaugeOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { UseProjection } from '@deepseek-ai/dsh-api-session-controller/client'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionStatsProjection } from '@deepseek-ai/dsh-session-stats/client'
import type { TaskUsageProjection, TokenUsageProjection } from '@deepseek-ai/dsh-token-meter/client'
import type { ChatViewSlotProps, PerformanceUsageInjected } from '../contract/slots.ts'
import { formatTokensPerSecond } from './message-chrome.ts'
import { formatCacheHitPercent, formatExactTokens, formatTokens } from './token-format.ts'
import { useStatDialog } from './stat-dialog.ts'
import css from './StatsPills.module.css'
import dialogCss from './stat-dialog.module.css'

/**
 * Compact duration: 45.2s under a minute, 2m42s from there on.
 * @param ms - duration in milliseconds.
 * @param t - Composer translations for the active locale.
 * @returns display string.
 */
export function formatDuration(ms: number, t: ChatViewSlotProps['t']): string {
  const s = ms / 1_000
  if (s < 60) return t('duration.compactSeconds', { seconds: Math.round(s * 10) / 10 })
  const whole = Math.round(s)
  return t('duration.compactMinutes', {
    minutes: Math.floor(whole / 60),
    seconds: whole % 60,
  })
}

/**
 * Display-ready cache-hit share of prompt-side input for the selected usage scope.
 * @param usage - the session's token-usage projection value.
 * @returns integer text when integer rounding stays below 100, otherwise the
 * minimum decimal precision that still rounds below 100; a full hit returns
 * 100, and no billed input returns null.
 */
export function cacheHitPercent(usage: TokenUsageProjection): string | null {
  if (usage.partial || usage.partialRead || usage.unclassifiedTokens) return null
  const denominator = billedInputTokens(usage)
  return formatCacheHitPercent(usage.cacheReadTokens, denominator)
}

/**
 * Include prompt tokens that lack a cache classification.
 * @param usage - the session's token-usage projection value.
 * @returns billed input tokens.
 */
export function billedInputTokens(usage: TokenUsageProjection): number {
  return usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + (usage.unclassifiedTokens ?? 0)
}

type Translate = ChatViewSlotProps['t']

/** Hooks and locale shared by composer statistics. */
export interface StatPillProps extends InjectFace<PerformanceUsageInjected> {
  useProjection: UseProjection
  /** The owning dock's locale seat. */
  t: Translate
}

/** Dock entry id carried as `data-composer-stat` on each pill. */
type StatId = 'activity' | 'usage'

interface PillContent {
  stat: StatId
  icon: ReactNode
  label: ReactNode
  /** The full reading as plain text: the accessible name and the tooltip shown while the label is cut off. */
  text: string
}

function exactCount(value: number, t: Translate): string {
  return t('message.turnUsage.count', { count: formatExactTokens(value, t) })
}

/** One or two reading segments, visually joined by a separator glyph. */
function reading(first: string, second: string | null): Pick<PillContent, 'label' | 'text'> {
  if (second === null) return { label: first, text: first }
  return {
    label: (
      <>
        {first}
        <span className={css.sep} aria-hidden>·</span>
        {second}
      </>
    ),
    text: `${first} · ${second}`,
  }
}

function decodeSpeed(stats: SessionStatsProjection, t: Translate): string {
  return t('message.tokensPerSecond', {
    tps: formatTokensPerSecond(stats.decodeTokens / (stats.decodeMs / 1_000)),
  })
}

/** The full reading above a pill, only while an ellipsis cuts its label; the delay matches the dock's context meter. */
const FULL_READING_TOOLTIP = { side: 'top', portal: true, delayMs: 200, onlyWhenClipped: true } as const

/** A static reading: used when the pill has no dialog rows or the mode is Compact. */
function PlainPill({ stat, icon, label, text }: PillContent) {
  return (
    <span className={css.anchor} data-composer-stat={stat}>
      {/* No dialog carries a static reading, so a tap also pins the full text. */}
      <Tooltip label={text} {...FULL_READING_TOOLTIP} openOnClick>
        <span className={css.pill}>
          {icon}
          <span className={css.label}>{label}</span>
        </span>
      </Tooltip>
    </span>
  )
}

/**
 * A pill button opening its own portaled dialog. Each pill owns its open
 * state; useStatDialog closes it on Escape or an outside pointerdown or click,
 * so at most one dialog is open across the dock.
 */
function DialogPill({ stat, icon, label, text, title, titleValue, children }: PillContent & {
  title: string
  titleValue?: string
  children: ReactNode
}) {
  const { open, setOpen, rootRef, panelRef, anchorName } = useStatDialog()
  return (
    <span ref={rootRef} style={{ anchorName }} className={css.anchor} data-composer-stat={stat}>
      {/* The open dialog already shows every figure; a tooltip would cover it. */}
      <Tooltip label={text} {...FULL_READING_TOOLTIP} disabled={open}>
        <button
          type="button"
          className={css.pill}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={text}
          onClick={() => { setOpen(!open) }}
        >
          {icon}
          <span className={css.label}>{label}</span>
        </button>
      </Tooltip>
      {open && createPortal(
        <div
          ref={panelRef}
          className={dialogCss.panel}
          role="dialog"
          aria-label={title}
          style={{ positionAnchor: anchorName }}
        >
          <div className={dialogCss.title}>
            <span className={dialogCss.titleLabel}>
              {icon}
              {title}
            </span>
            {titleValue !== undefined && <span className={dialogCss.titleValue}>{titleValue}</span>}
          </div>
          <div className={dialogCss.titleRule} aria-hidden />
          {children}
        </div>,
        document.body,
      )}
    </span>
  )
}

/**
 * Turn and step counts with whole-session speed, opening the time and speed
 * dialog; Compact keeps only the speed reading.
 */
export const ActivityPill = memo(function ActivityPill({ useProjection, usePerformanceUsage, t }: StatPillProps) {
  const mode = usePerformanceUsage(value => value)
  const stats = useProjection('sessionStats')
  if (stats === undefined || stats.steps === 0) return null
  const speed = stats.decodeMs > 0 ? decodeSpeed(stats, t) : null
  const icon = <IconGaugeOutlineRegular />
  if (mode === 'compact') {
    if (speed === null) return null
    return <PlainPill stat="activity" icon={icon} {...reading(speed, null)} />
  }
  const counts = t('stats.counts', { turns: stats.turns, steps: stats.steps })
  const content: PillContent = { stat: 'activity', icon, ...reading(counts, speed) }
  if (stats.llmMs <= 0 && stats.toolMs <= 0 && stats.ttftSteps <= 0 && speed === null) return <PlainPill {...content} />
  return (
    // The counts head the dialog, so a cut-off reading stays complete once the dialog opens.
    <DialogPill {...content} title={t('stats.dialog.title')} titleValue={counts}>
      <dl className={dialogCss.details} data-session-stats-details>
        {stats.llmMs > 0 && (
          <>
            <dt>{t('stats.dialog.llmTime')}</dt>
            <dd>{formatDuration(stats.llmMs, t)}</dd>
          </>
        )}
        {stats.toolMs > 0 && (
          <>
            <dt>{t('stats.dialog.toolTime')}</dt>
            <dd>{formatDuration(stats.toolMs, t)}</dd>
          </>
        )}
        {stats.ttftSteps > 0 && (
          <>
            <dt>{t('stats.dialog.ttft')}</dt>
            <dd>{formatDuration(stats.ttftMs / stats.ttftSteps, t)}</dd>
          </>
        )}
        {speed !== null && (
          <>
            <dt>{t('stats.dialog.speed')}</dt>
            <dd>{speed}</dd>
          </>
        )}
      </dl>
    </DialogPill>
  )
})

/** Incomplete counters with no known tokens provide no useful lower bound. */
function measuredCount(value: number, partial: boolean, t: Translate): string {
  if (!partial) return exactCount(value, t)
  if (value === 0) return t('stats.task.unknown')
  return `≥ ${exactCount(value, t)}`
}

function taskCounters(task: TaskUsageProjection): TokenUsageProjection {
  return {
    uncachedInputTokens: task.input,
    outputTokens: task.output,
    cacheReadTokens: task.read,
    cacheWriteTokens: task.write,
    unclassifiedTokens: task.unclassified,
    partialRead: task.partialRead,
    partialWrite: task.partialWrite,
    partial: task.unknown > 0 || task.unsettled > 0 || task.calls === 0,
  }
}

/** Task attribution overlaps the prompt and output counters. */
function TaskDetails({ task, t }: { task: TaskUsageProjection; t: Translate }) {
  const prefix = task.prefix?.change
  const partial = task.unknown > 0 || task.unsettled > 0
  let cost = t('stats.task.unknown')
  if (task.calls > 0 && !partial && task.unpriced === 0 && task.rateVersion !== null) {
    cost = task.usd.toLocaleString(undefined, { maximumSignificantDigits: 8 })
  }
  return (
    <>
      <dt>{t('stats.task.calls')}</dt><dd>{task.calls}{task.callLimit !== null && ` / ${task.callLimit}`}</dd>
      <dt>{t('stats.task.tools')}</dt><dd>{task.tools}</dd>
      {task.failed > 0 && <><dt>{t('stats.task.failed')}</dt><dd>{task.failed}</dd></>}
      {task.unsettled > 0 && <><dt>{t('stats.task.pending')}</dt><dd>{task.unsettled}</dd></>}
      {task.previousUnsettled > 0 && <><dt>{t('stats.task.previous')}</dt><dd>{task.previousUnsettled}</dd></>}
      <dt>{t('stats.task.cost')}</dt><dd>{cost}</dd>
      {task.rateVersion && (
        <>
          <dt>{t('stats.task.rate')}</dt>
          <dd className={dialogCss.route}>{task.mixedRates ? t('stats.task.mixed') : task.rateVersion}</dd>
        </>
      )}
      {task.workers > 0 && <><dt>{t('stats.task.workers')}</dt><dd>{measuredCount(task.workers, partial, t)}</dd></>}
      {task.retries > 0 && <><dt>{t('stats.task.retries')}</dt><dd>{measuredCount(task.retries, partial, t)}</dd></>}
      {task.summaries > 0 && <><dt>{t('stats.task.summaries')}</dt><dd>{measuredCount(task.summaries, partial, t)}</dd></>}
      {task.afterCutCalls > 0 && (
        <>
          <dt>{t('stats.task.afterCut', { calls: task.afterCutCalls })}</dt>
          <dd>{measuredCount(task.afterCut, partial, t)}</dd>
        </>
      )}
      {prefix && (
        <>
          <dt>{t('stats.task.prefix')}</dt>
          <dd>{t(prefix === 'tools' ? 'stats.task.toolsChanged' : `stats.task.${prefix}`)}</dd>
        </>
      )}
    </>
  )
}

/** Workers report only local attempts. Root task reservations include their workers. */
export const UsagePill = memo(function UsagePill({ useProjection, usePerformanceUsage, t }: StatPillProps) {
  const mode = usePerformanceUsage(value => value)
  const session = useProjection('tokenUsage')
  const ledger = useProjection('taskUsage')
  const task = ledger && !ledger.workerView && (ledger.invalid || ledger.calls > 0 || ledger.tools > 0 || ledger.previousUnsettled > 0)
    ? ledger : undefined
  const icon = <IconDatabaseOutlineRegular />
  if (task?.invalid) {
    return (
      <DialogPill stat="usage" icon={icon} {...reading(t('stats.task.unknown'), null)} title={t('stats.task.title')}>
        {t('stats.task.invalid')}
      </DialogPill>
    )
  }
  const usage = task ? taskCounters(task) : session
  if (usage === undefined) return null
  const total = billedInputTokens(usage) + usage.outputTokens
  const inherited = usage.inherited
  if (!task && !usage.attempts && !total && !inherited?.tokens && !inherited?.partial) return null
  const partial = !!usage.partial
  const percent = cacheHitPercent(usage)
  let coverage = percent === null ? null : t('stats.cacheHit', { percent })
  if (partial) coverage = t('stats.task.partial')
  if (task && task.unsettled > 0) coverage = t('stats.task.pending')
  const exact = measuredCount(total, partial, t)
  const short = partial ? exact : t('message.turnUsage.count', { count: formatTokens(total, t) })
  const compact = mode === 'compact' || (partial && total === 0)
  let title = t('stats.dialog.usageTitle')
  if (task) title = t('stats.task.title')
  if (inherited) title = t('stats.task.worker')
  return (
    <DialogPill
      stat="usage" icon={icon}
      {...(compact ? reading(coverage ?? short, null) : reading(short, coverage))}
      title={title} titleValue={exact}
    >
      <dl className={dialogCss.details} data-session-stats-usage>
        {!task && !inherited && <><dt>{t('stats.task.scope')}</dt><dd>{t('stats.task.session')}</dd></>}
        {inherited && (
          <>
            <dt>{t('stats.task.inherited')}</dt>
            <dd>{measuredCount(inherited.tokens, inherited.partial, t)}</dd>
          </>
        )}
        <dt>{t('message.turnUsage.cacheHit')}</dt><dd>{percent === null ? t('stats.task.unknown') : `${percent}%`}</dd>
        <dt>{t('message.turnUsage.input')}</dt>
        <dd>{measuredCount(usage.uncachedInputTokens, partial || !!usage.unclassifiedTokens, t)}</dd>
        <dt>{t('message.turnUsage.cacheRead')}</dt>
        <dd>{measuredCount(usage.cacheReadTokens, partial || !!usage.partialRead, t)}</dd>
        <dt>{t('message.turnUsage.cacheWrite')}</dt>
        <dd>{measuredCount(usage.cacheWriteTokens, partial || !!usage.partialWrite, t)}</dd>
        <dt>{t('message.turnUsage.output')}</dt>
        <dd>{measuredCount(usage.outputTokens, partial, t)}</dd>
        {!!usage.unclassifiedTokens && (
          <>
            <dt>{t('stats.task.unclassified')}</dt>
            <dd>{measuredCount(usage.unclassifiedTokens, partial, t)}</dd>
          </>
        )}
        {task && <TaskDetails task={task} t={t} />}
      </dl>
    </DialogPill>
  )
})
