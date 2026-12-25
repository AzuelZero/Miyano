import { describe, expect, it } from 'vitest'
import type { RouteLocationNormalized, RouterScrollBehavior } from 'vue-router'
import router from './index'

// A screen opens from its top. Without a scrollBehavior Vue Router leaves
// the scroll alone and one screen's position carries into the next: a
// routine opened at its foot after saving from the (scrolled) editor, with
// its title and its sync mark off-screen.

const scroll = router.options.scrollBehavior as RouterScrollBehavior
const anywhere = {} as RouteLocationNormalized

describe('router scrollBehavior', () => {
  it('a new screen opens from its top', () => {
    expect(scroll(anywhere, anywhere, null)).toEqual({ top: 0 })
  })

  it('back and forward restore where the screen was left', () => {
    const saved = { left: 0, top: 480 }
    expect(scroll(anywhere, anywhere, saved)).toBe(saved)
  })
})
