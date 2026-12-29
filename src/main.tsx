import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import ErrorBoundary from './ui/ErrorBoundary'
import { initTheme } from './app/theme'
import { completeAuthFromRedirect, initAuth, initNativeAuthListener } from './app/dropboxauth'
import { initBackButton } from './app/backbutton'

initTheme() // apply the saved theme before first paint

const render = () =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  )

// First paint must never wait on the native bridge. On an old/slow Android
// System WebView (e.g. Chrome 96 on a 2013 Kindle Fire HDX) the Capacitor
// bridge can be injected AFTER this module runs, so an awaited plugin call
// (Preferences, App) hangs and the app never paints — a black screen. So:
// (1) cap the pre-paint auth hydration with a timeout, and (2) attach the
// native-only listeners AFTER first paint, since the OAuth deep link and the
// back-press both arrive later anyway.
const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T | undefined> =>
  Promise.race([
    p,
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), ms)),
  ])

void (async () => {
  // Needed before first paint: isConnected() is read synchronously during
  // render, and completeAuthFromRedirect finishes the web OAuth return. Capped
  // so a stalled bridge can't block the UI; on failure the picker re-surfaces it.
  try {
    await withTimeout(
      (async () => {
        await initAuth()
        await completeAuthFromRedirect()
      })(),
      2500,
    )
  } catch (e) {
    console.error('Dropbox auth did not complete:', e)
  } finally {
    render()
  }

  // These do not gate first paint — a not-ready bridge must not stall startup.
  // Both are no-ops on web.
  void initBackButton() // Android back = navigate, not quit
  void initNativeAuthListener() // native: receive the OAuth deep link
})()
