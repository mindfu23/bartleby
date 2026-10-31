// @vitest-environment happy-dom
import { afterEach, describe, it, expect, vi } from 'vitest'
import { render, cleanup } from '@testing-library/react'
import { act } from 'react'
import { useBackHandler } from '../useBackHandler'
import { handleBack } from '../../app/backbutton'

afterEach(cleanup)

function Probe({ active, onBack }: { active: boolean; onBack: () => void }) {
  useBackHandler(active, onBack)
  return null
}

describe('useBackHandler', () => {
  it('registers only while active and unregisters on unmount', () => {
    const onBack = vi.fn()
    const { rerender, unmount } = render(<Probe active={false} onBack={onBack} />)
    expect(handleBack()).toBe(false)

    rerender(<Probe active onBack={onBack} />)
    act(() => {
      expect(handleBack()).toBe(true)
    })
    expect(onBack).toHaveBeenCalledTimes(1)

    unmount()
    expect(handleBack()).toBe(false)
  })

  it('always runs the latest callback without re-pushing per render', () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender, unmount } = render(<Probe active onBack={first} />)
    rerender(<Probe active onBack={second} />)
    act(() => {
      expect(handleBack()).toBe(true)
    })
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
    unmount()
    expect(handleBack()).toBe(false) // still just one registration to remove
  })

  it('later-activated handlers sit on top of earlier ones', () => {
    const shell = vi.fn()
    const dialog = vi.fn()
    const view = render(
      <>
        <Probe active onBack={shell} />
        <Probe active={false} onBack={dialog} />
      </>,
    )
    view.rerender(
      <>
        <Probe active onBack={shell} />
        <Probe active onBack={dialog} />
      </>,
    )
    act(() => {
      expect(handleBack()).toBe(true)
    })
    expect(dialog).toHaveBeenCalledTimes(1)
    expect(shell).not.toHaveBeenCalled()
    view.unmount()
    expect(handleBack()).toBe(false)
  })
})
