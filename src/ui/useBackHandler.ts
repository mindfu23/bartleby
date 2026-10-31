import { useEffect, useRef } from 'react'
import { pushBackHandler } from '../app/backbutton'

/**
 * While `active`, register `onBack` as the top Android back handler
 * (see app/backbutton.ts). Dialogs pass `true` for their mounted lifetime;
 * conditional UI (inline overlays, the app shell) passes its visibility.
 * The latest `onBack` closure always runs — registration doesn't re-push
 * on every render, so stack order reflects open order, not render count.
 */
export function useBackHandler(active: boolean, onBack: () => void): void {
  const ref = useRef(onBack)
  useEffect(() => {
    ref.current = onBack
  })
  useEffect(() => {
    if (!active) return
    return pushBackHandler(() => ref.current())
  }, [active])
}
