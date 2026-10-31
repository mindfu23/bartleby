import { describe, it, expect, vi } from 'vitest'
import { pushBackHandler, handleBack } from '../backbutton'

describe('back-handler stack', () => {
  it('returns false with nothing registered', () => {
    expect(handleBack()).toBe(false)
  })

  it('runs the most recently pushed handler only', () => {
    const below = vi.fn()
    const top = vi.fn()
    const popBelow = pushBackHandler(below)
    const popTop = pushBackHandler(top)

    expect(handleBack()).toBe(true)
    expect(top).toHaveBeenCalledTimes(1)
    expect(below).not.toHaveBeenCalled()

    popTop()
    expect(handleBack()).toBe(true)
    expect(below).toHaveBeenCalledTimes(1)
    popBelow()
    expect(handleBack()).toBe(false)
  })

  it('unregisters out of order without disturbing the rest', () => {
    const a = vi.fn()
    const b = vi.fn()
    const c = vi.fn()
    const popA = pushBackHandler(a)
    const popB = pushBackHandler(b)
    const popC = pushBackHandler(c)

    popB() // middle handler's UI closed by other means (e.g. tapped Cancel)
    expect(handleBack()).toBe(true)
    expect(c).toHaveBeenCalledTimes(1)
    popC()
    expect(handleBack()).toBe(true)
    expect(a).toHaveBeenCalledTimes(1)
    expect(b).not.toHaveBeenCalled()
    popA()
    expect(handleBack()).toBe(false)
  })

  it('unregister is idempotent and never pops someone else', () => {
    const a = vi.fn()
    const b = vi.fn()
    const popA = pushBackHandler(a)
    popA()
    const popB = pushBackHandler(b)
    popA() // stale double-unregister must not remove b
    expect(handleBack()).toBe(true)
    expect(b).toHaveBeenCalledTimes(1)
    popB()
    expect(handleBack()).toBe(false)
  })

  it('same handler pushed twice unregisters one instance at a time', () => {
    const h = vi.fn()
    const pop1 = pushBackHandler(h)
    const pop2 = pushBackHandler(h)
    pop1()
    expect(handleBack()).toBe(true)
    expect(h).toHaveBeenCalledTimes(1)
    pop2()
    expect(handleBack()).toBe(false)
  })
})
