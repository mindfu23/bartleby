import { isNative } from './storage'

/**
 * Android hardware/gesture back support (Android polish #1).
 *
 * Without a listener, Capacitor's default back behaviour QUITS the app from
 * any screen — mid-edit. Instead we keep a stack of back handlers: whatever
 * is "on top" of the UI (a dialog, then the app shell) registers a handler
 * while it's mounted, and a back press runs the topmost one. When the stack
 * is empty (open screen, nothing showing) the app is minimized — Android's
 * root-of-task convention — never killed, so state survives.
 *
 * Pure stack here so it's unit-testable; the Capacitor listener is attached
 * once at startup via initBackButton() (a no-op on web).
 */

type BackHandler = () => void

const stack: BackHandler[] = []

/** Register `h` as the current top back handler. Returns an unregister
 *  function (idempotent, and safe if handlers unregister out of order). */
export function pushBackHandler(h: BackHandler): () => void {
  stack.push(h)
  return () => {
    const i = stack.lastIndexOf(h)
    if (i >= 0) stack.splice(i, 1)
  }
}

/** Run the topmost handler. False = stack empty (caller should minimize). */
export function handleBack(): boolean {
  const top = stack[stack.length - 1]
  if (!top) return false
  top()
  return true
}

/** Attach the native back-button listener. No-op on web. */
export async function initBackButton(): Promise<void> {
  if (!isNative()) return
  const { App } = await import('@capacitor/app')
  await App.addListener('backButton', () => {
    if (!handleBack()) void App.minimizeApp()
  })
}
