import { describe, expect, it } from 'vitest'
import type { Obstacle, Table } from '../src/physics/types'
import { findReflectionAim, replayAimShot, aimOverlayGeometry, DEFAULT_AIM_OPTIONS } from '../src/physics/aim'

/**
 * The task's canonical geometry is O=(0,0), vertical mirror x=4 (y in [-3,3]),
 * exit (0,2) r=0.2. A 100x100 table keeps the four boundary walls away from
 * the experiment, so every coordinate is translated by (10,10); the relative
 * mirrored centre stays at (8,2).
 */
const T = 10
function makeTable(obstacles: Obstacle[], exit: { x: number; y: number; r: number }, w = 100, h = 100): Table {
  return {
    width: w,
    height: h,
    obstacles,
    exit: { center: { x: exit.x, y: exit.y }, radius: exit.r },
  }
}

const canonicalMirror = {
  id: 'mirror',
  kind: 'segment' as const,
  name: '竖镜面',
  a: { x: 4 + T, y: -3 + T },
  b: { x: 4 + T, y: 3 + T },
}
const canonicalExit = { x: 0 + T, y: 2 + T, r: 0.2 }
const canonicalEmitter = { x: 0 + T, y: 0 + T, angleDeg: 0, speed: 100 }
const THETA_STAR = (Math.atan2(2, 8) * 180) / Math.PI // ≈ 14.036°

function aimFor(table: Table, mirrorId = 'mirror', extra: Record<string, unknown> = {}) {
  return findReflectionAim(
    { table, emitter: canonicalEmitter, mirrorId, version: 1 },
    { ...DEFAULT_AIM_OPTIONS, rangeLo: -30, rangeHi: 60, ...extra },
  )
}

describe('one-reflection aiming — canonical mirror reduction', () => {
  it('derives the direction from the mirrored centre (relative (8,2)) and proves an interval', () => {
    const table = makeTable([canonicalMirror], canonicalExit)
    const result = aimFor(table)
    expect(result.status).toBe('found')
    expect(result.incomplete).toBe(false)
    expect(result.intervals.length).toBeGreaterThan(0)
    const best = result.intervals[0]
    // The exact mirror-law angle must lie inside the proven interval.
    expect(THETA_STAR).toBeGreaterThan(best.lo)
    expect(THETA_STAR).toBeLessThan(best.hi)
    expect(best.middle).toBeCloseTo(THETA_STAR, 1)
    // Mirrored centre relative to the launch point is (8,2).
    const overlay = aimOverlayGeometry({ table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 }, result)!
    expect(overlay.mirroredCenter.x - canonicalEmitter.x).toBeCloseTo(8, 9)
    expect(overlay.mirroredCenter.y - canonicalEmitter.y).toBeCloseTo(2, 9)
    expect(overlay.mirroredRadius).toBeCloseTo(0.2, 9)
    // Predicted bounce is on the mirror interior at (14,11).
    expect(best.bounce.x).toBeCloseTo(14, 6)
    expect(best.bounce.y).toBeCloseTo(11, 6)
  })

  it('replays the middle angle through the parent engine: exactly one mirror bounce then the exit', () => {
    const table = makeTable([canonicalMirror], canonicalExit)
    const result = aimFor(table)
    const middle = result.intervals[0].middle
    const replay = replayAimShot({ table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 }, middle)
    expect(replay.ok).toBe(true)
    expect(replay.status).toBe('won')
    expect(replay.contacts.length).toBe(2)
    expect(replay.contacts[0].entityId).toBe('mirror')
    expect(replay.contacts[0].tangent).toBe(false)
    expect(replay.contacts[1].success).toBe(true)
    expect(replay.polyline).toHaveLength(3)
  })

  it('proves the WHOLE interval: every sampled angle inside wins with exactly one bounce', () => {
    const table = makeTable([canonicalMirror], canonicalExit)
    const result = aimFor(table)
    const iv = result.intervals[0]
    for (let k = 1; k <= 9; k += 1) {
      const a = iv.lo + ((iv.hi - iv.lo) * k) / 10
      const replay = replayAimShot({ table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 }, a)
      expect(replay.ok, `angle ${a} inside [${iv.lo}, ${iv.hi}] must win`).toBe(true)
      expect(replay.contacts.length).toBe(2)
      expect(replay.contacts[0].entityId).toBe('mirror')
    }
    // Directions well outside the exit's angular cone cannot enter it at all.
    const far = [iv.lo - 20, iv.hi + 20]
    for (const a of far) {
      const replay = replayAimShot({ table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 }, a)
      expect(replay.ok, `far angle ${a} must not be an accepted one-bounce hint`).toBe(false)
    }
  })

  it('interval width shrinks with the exit radius (narrow exit)', () => {
    const wide = aimFor(makeTable([canonicalMirror], { ...canonicalExit, r: 1 }))
    const narrow = aimFor(makeTable([canonicalMirror], { ...canonicalExit, r: 0.05 }))
    expect(wide.intervals[0].hi - wide.intervals[0].lo).toBeGreaterThan(
      narrow.intervals[0].hi - narrow.intervals[0].lo,
    )
    // The narrow interval still contains the exact mirror-law angle.
    expect(THETA_STAR).toBeGreaterThan(narrow.intervals[0].lo)
    expect(THETA_STAR).toBeLessThan(narrow.intervals[0].hi)
  })

  it('sweep method reaches the same solution', () => {
    const table = makeTable([canonicalMirror], canonicalExit)
    const result = aimFor(table, 'mirror', { method: 'sweep', rootCellDeg: 0.5, minCellDeg: 0.001 })
    expect(result.status).toBe('found')
    const iv = result.intervals[0]
    expect(THETA_STAR).toBeGreaterThan(iv.lo)
    expect(THETA_STAR).toBeLessThan(iv.hi)
    const replay = replayAimShot({ table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 }, iv.middle)
    expect(replay.ok).toBe(true)
  })
})

describe('one-reflection aiming — false solutions beyond the finite mirror', () => {
  it('rejects directions whose mirror-line crossing falls outside the segment', () => {
    // Short mirror y in [10,11]; the exit at (10,14) would need a bounce at
    // y=12, beyond the endpoint. Only that hopeless span is searched.
    const shortMirror = {
      id: 'mirror',
      kind: 'segment' as const,
      name: '短镜面',
      a: { x: 14, y: 10 },
      b: { x: 14, y: 11 },
    }
    const table = makeTable([shortMirror], { x: 10, y: 14, r: 0.2 })
    const result = findReflectionAim(
      { table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 },
      { ...DEFAULT_AIM_OPTIONS, rangeLo: 20, rangeHi: 30 },
    )
    expect(result.status).toBe('empty')
    expect(result.intervals).toHaveLength(0)
    expect(result.rejections.some((r) => r.reason === 'mirror-coverage')).toBe(true)
  })

  it('an endpoint-only "solution" is never offered as a valid hint', () => {
    // The mirror-law angle 14.036° would bounce exactly on endpoint B=(14,11).
    // The solver must keep that angle out of every proven interval, and the
    // parent engine itself must classify the exact endpoint shot as
    // undetermined rather than a successful bank.
    const shortMirror = {
      id: 'mirror',
      kind: 'segment' as const,
      a: { x: 14, y: 10 },
      b: { x: 14, y: 11 },
    }
    const table = makeTable([shortMirror], { x: 10, y: 12, r: 0.2 })
    const result = findReflectionAim(
      { table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 },
      { ...DEFAULT_AIM_OPTIONS, rangeLo: 13, rangeHi: 15 },
    )
    for (const iv of result.intervals) {
      const containsEndpoint = THETA_STAR >= iv.lo && THETA_STAR <= iv.hi
      expect(containsEndpoint).toBe(false)
    }
    const replay = replayAimShot({ table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 }, THETA_STAR)
    expect(replay.ok).toBe(false)
    expect(replay.status === 'undetermined' || replay.contacts.length !== 2 || !replay.contacts[1]?.success).toBe(true)
  })

  it('a collinear (grazing) launch angle is excluded, not accepted', () => {
    const table = makeTable([canonicalMirror], canonicalExit)
    // 0° is parallel to the vertical mirror line's normal... it hits the
    // mirror; the truly collinear direction is 90° (straight down, parallel
    // to the segment). Search a tight span around it.
    const result = findReflectionAim(
      { table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 },
      { ...DEFAULT_AIM_OPTIONS, rangeLo: 89, rangeHi: 91 },
    )
    expect(result.intervals).toHaveLength(0)
    expect(['empty', 'incomplete']).toContain(result.status)
  })
})

describe('one-reflection aiming — two-leg occlusion', () => {
  it('a leg-1 blocker invalidates the hint and is named in the exclusions', () => {
    const blocker: Obstacle = {
      id: 'blocker',
      kind: 'disc',
      name: '前段遮挡圆盘',
      center: { x: 12, y: 10.5 },
      radius: 0.4,
    }
    const blocked = makeTable([canonicalMirror, blocker], canonicalExit)
    const result = aimFor(blocked)
    expect(result.intervals).toHaveLength(0)
    expect(result.rejections.some((r) => r.reason === 'pre-blocked' && r.entityId === 'blocker')).toBe(true)

    // Moving the blocker off the corridor restores the hint.
    const moved: Obstacle = { ...blocker, center: { x: 12, y: 8 } }
    const clear = makeTable([canonicalMirror, moved], canonicalExit)
    expect(aimFor(clear).status).toBe('found')
  })

  it('a blocker placed near the reflection point (leg 2) invalidates the old hint', () => {
    // Midpoint of bounce (14,11) -> exit (10,12) is (12,11.5).
    const blocker: Obstacle = {
      id: 'post',
      kind: 'disc',
      name: '后段遮挡圆盘',
      center: { x: 12, y: 11.5 },
      radius: 0.25,
    }
    const table = makeTable([canonicalMirror, blocker], canonicalExit)
    const result = aimFor(table)
    expect(result.intervals).toHaveLength(0)
    expect(result.rejections.some((r) => r.reason === 'post-blocked' && r.entityId === 'post')).toBe(true)
    // No interval may cover the formerly valid angle.
    for (const iv of result.intervals) {
      expect(THETA_STAR >= iv.lo && THETA_STAR <= iv.hi).toBe(false)
    }
  })

  it('an unproven candidate never wins: direct replay of a blocked angle fails', () => {
    const blocker: Obstacle = {
      id: 'post',
      kind: 'segment',
      name: '后段挡板',
      a: { x: 12.5, y: 11 },
      b: { x: 12.5, y: 12 },
    }
    const table = makeTable([canonicalMirror, blocker], canonicalExit)
    const replay = replayAimShot({ table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 }, THETA_STAR)
    // The blocker is met before the exit, so this is not an accepted one-bounce
    // hint even if the marble eventually sinks after further bounces.
    expect(replay.ok).toBe(false)
    expect(replay.eventuallyWon === false || replay.contacts[1]?.entityId === 'post').toBe(true)
    expect(replay.contacts.find((c) => c.entityId === 'post')).toBeTruthy()
  })
})

describe('one-reflection aiming — budget and coverage discipline', () => {
  it('an exhausted budget reports incomplete, never empty', () => {
    const table = makeTable([canonicalMirror], canonicalExit)
    const result = findReflectionAim(
      { table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 },
      { ...DEFAULT_AIM_OPTIONS, method: 'sweep', rangeLo: -90, rangeHi: 90, rootCellDeg: 1, minCellDeg: 0.0005, budget: 3 },
    )
    expect(result.incomplete).toBe(true)
    expect(result.status).toBe('incomplete')
    expect(result.used).toBeGreaterThanOrEqual(3)
  })

  it('says empty only after the whole range was resolved without a valid angle', () => {
    // Exit behind the launch side relative to the mirror: a reflected ray
    // from x=14 travelling back left can still reach (10,*)... instead place
    // the exit where leg 2 geometry provably fails: far on the mirror side.
    const table = makeTable([canonicalMirror], { x: 30, y: 10, r: 0.2 })
    const result = findReflectionAim(
      { table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 },
      { ...DEFAULT_AIM_OPTIONS, rangeLo: -45, rangeHi: 45, budget: 8000 },
    )
    expect(result.status).toBe('empty')
    expect(result.incomplete).toBe(false)
    expect(result.used).toBeLessThan(8000)
  })

  it('rejects bad inputs', () => {
    const table = makeTable([canonicalMirror], canonicalExit)
    expect(
      findReflectionAim(
        { table, emitter: canonicalEmitter, mirrorId: 'missing', version: 1 },
        { ...DEFAULT_AIM_OPTIONS },
      ).status,
    ).toBe('no-mirror')
    expect(
      findReflectionAim(
        { table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 },
        { ...DEFAULT_AIM_OPTIONS, rangeLo: 30, rangeHi: 10 },
      ).status,
    ).toBe('invalid-range')
  })

  it('echoes the level revision so the UI can expire hints after edits', () => {
    const table = makeTable([canonicalMirror], canonicalExit)
    const result = findReflectionAim(
      { table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 7 },
      { ...DEFAULT_AIM_OPTIONS },
    )
    expect(result.levelVersion).toBe(7)
  })

  it('does not mutate the table or emitter while solving or replaying', () => {
    const table = makeTable([canonicalMirror], canonicalExit)
    const snapshot = JSON.parse(JSON.stringify(table)) as Table
    const emitterSnapshot = { ...canonicalEmitter }
    const result = aimFor(table)
    replayAimShot({ table, emitter: canonicalEmitter, mirrorId: 'mirror', version: 1 }, result.intervals[0].middle)
    expect(JSON.parse(JSON.stringify(table))).toEqual(snapshot)
    expect(canonicalEmitter).toEqual(emitterSnapshot)
  })
})
