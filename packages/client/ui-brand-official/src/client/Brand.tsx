/** Seek artwork for the existing sidebar and empty-conversation slots. */
import { useId } from 'react'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'

const s = 'M16.9 7.2C15.9 4.8 14 4 11.6 4C8.6 4 6.8 5.8 6.8 8.1C6.8 10.4 8.4 11.3 12 12.1C15.4 12.8 17.1 13.7 17.1 16C17.1 18.4 15 20 12.1 20C9.4 20 7.4 18.9 6.4 16.7'
const e = 'M1 14H10.8C10.8 10.2 8.9 8 6 8C2.9 8 1 10.5 1 14C1 17.8 3.2 20 6.2 20C8.2 20 9.6 19.3 10.5 17.7'

/**
 * Render the Seek monogram in the current surface's foreground color.
 * @param props - size supplied by the sidebar or conversation.
 * @returns square mark.
 */
export function OfficialBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  const mask = useId()
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <mask id={mask}>
        <rect width="24" height="24" rx="6" fill="white" />
        <path d={s} fill="none" stroke="black" strokeLinecap="round" strokeWidth="2.8" />
      </mask>
      <rect width="24" height="24" mask={`url(#${mask})`} fill="currentColor" />
    </svg>
  )
}

/** @returns the independent Seek wordmark, aligned with the 24 px sidebar mark. */
export function OfficialBrandName() {
  return (
    <svg width="55" height="24" viewBox="0 0 55 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={s} transform="translate(-4 0)" />
      <path d={e} transform="translate(15 0)" />
      <path d={e} transform="translate(28 0)" />
      <path d="M43 3.6V20M52.3 8L43 16.4M46.7 13.2L53 20" />
    </svg>
  )
}
