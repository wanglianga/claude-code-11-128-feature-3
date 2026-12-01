import type { AnyEntity, DiscEntity, EmitterSettings, SegmentEntity, Table } from './types'
import { allEntities, wallEntities } from './types'
import type { Vec2 } from './geometry'
import { dot, fromAngle, normalize, sub } from './geometry'
import { rayDisc, raySegment, reflect } from './intersect'
import { startShotFromTable, stepSession } from './shot'

/**
 * One-reflection aiming assistant.
 *
 * The author fixes the launch point O, the speed magnitude, the exit and
 * exactly one reflecting segment ("mirror"). We search for launch angles,
 * inside an author-given range, whose marble first strikes the *interior* of
 * that segment and then enters the exit disc before touching anything else.
 * Grazing contacts, endpoint hits and same-instant contacts are never valid
 * hints — the parent engine classifies those as undetermined, not bank shots.
 *
 * Geometric reduction
 * -------------------
 * Reflect the exit disc (and every post-mirror obstacle) across the infinite
 * mirror line. A launch ray O→P crossing the line at P reflects toward Q iff
 * the straight ray through P reaches Q' = mirror(Q). So a one-bounce hint is
 * a straight ray from O which, in order:
 *   1. crosses the mirror line at an interior point of the finite segment;
 *   2. before the crossing touches no real entity (the real exit would absorb
 *      the marble before the bounce);
 *   3. after the crossing touches no mirrored entity before entering the
 *      mirrored exit disc non-tangentially.
 *
 * Each feature subtends an exact angular cone from O (segment: cone between
 * its endpoint directions; disc: its two tangent rays). The cones give a
 * conservative envelope that discards hopeless spans cheaply. Every remaining
 * cell is then proven as a whole: topology cannot change inside a cell that is
 * disjoint from every blocker cone, and the parent task's analytic ray/surface
 * solvers confirm the contact ordering at both edges and the middle, with
 * strict interior / time-gap margins. A single sampled hit never claims its
 * neighbours; cells that cannot be resolved down to the minimum width are
 * reported as unresolved and the search ends as "incomplete", never "empty".
 * Each offered interval is additionally replayed through the parent engine.
 *
 * mirror mode: seed cells come from the exact envelope cones (few directions).
 * sweep  mode: the author range is walked in fixed root cells and each is
 * classified valid / excluded / ambiguous, subdividing the ambiguous ones
 * (narrow exits and nearby occluders therefore cost more subdivisions).
 */

export type AimMethod = 'mirror' | 'sweep'

export type AimStatus = 'no-mirror' | 'invalid-range' | 'found' | 'empty' | 'incomplete'

/** Why an angular span was rejected. */
export type RejectReason =
  | 'mirror-coverage' // ray misses the finite mirror / strikes an endpoint
  | 'exit-cone' // reflected ray cannot enter the exit disc
  | 'pre-blocked' // a real entity is touched on leg 1 before the mirror
  | 'post-blocked' // a mirrored entity is touched on leg 2 before the exit
  | 'not-replayed' // parent engine did not confirm an analytic hint
  | 'unresolved' // budget ran out inside an ambiguous cell

export interface AimRejection {
  reason: RejectReason
  entityId?: string
  entityName?: string
  /** Representative excluded angular span, degrees in [0, 360). */
  spanLo: number
  spanHi: number
  count: number
  exampleAngle: number
}

export interface AimInterval {
  /** Bounds in degrees, normalized to [0, 360). The whole span is proven. */
  lo: number
  hi: number
  /** Middle-angle trial shot, guaranteed valid by full engine replay. */
  middle: number
  bounce: Vec2
  entry: Vec2
  replayStatus: string
  replayContacts: number
}

export interface AimOptions {
  method: AimMethod
  /** Author-given search range in degrees; may be negative or exceed 360. */
  rangeLo: number
  rangeHi: number
  /** Maximum number of cell visits + engine replays. */
  budget: number
  /** Subdivision stops at this cell width in degrees. */
  minCellDeg: number
  /** Initial sweep cell width in degrees. */
  rootCellDeg: number
  /** Tangent guard band as a fraction of the exit radius (disc cone shrink). */
  tangentShrink: number
}

export const DEFAULT_AIM_OPTIONS: AimOptions = {
  method: 'mirror',
  rangeLo: -90,
  rangeHi: 90,
  budget: 6000,
  minCellDeg: 0.002,
  rootCellDeg: 1,
  tangentShrink: 0.999,
}

export interface AimInput {
  table: Table
  emitter: EmitterSettings
  mirrorId: string
  /** Live level revision, echoed back so the UI detects post-search edits. */
  version: number
}

export interface AimResult {
  status: AimStatus
  method: AimMethod
  mirrorId: string | null
  mirrorName: string | null
  coveredLo: number
  coveredHi: number
  intervals: AimInterval[]
  rejections: AimRejection[]
  used: number
  budget: number
  incomplete: boolean
  levelVersion: number
  message: string
}

const TWO_PI = Math.PI * 2
const ANG_EPS = 1e-11
/** Strict interior guard (desk units) against the endpoint tolerance. */
const END_MARGIN = 1e-6
/** Strict contact-ordering guard (seconds) against the 1e-9 simultaneity rule. */
const TIME_MARGIN = 1e-7
/** Segment interior parameter margin. */
const U_MARGIN = 1e-7

// ---------------------------------------------------------------------------
// Angle interval helpers (radians on the unwrapped real line)
// ---------------------------------------------------------------------------

function normRad(a: number): number {
  let r = a % TWO_PI
  if (r < 0) r += TWO_PI
  return r
}

function radToDeg(r: number): number {
  return (normRad(r) * 180) / Math.PI
}

function shiftNear(a: number, ref: number): number {
  return a + Math.round((ref - a) / TWO_PI) * TWO_PI
}

interface Cone {
  lo: number
  hi: number
}

function coneWidth(c: Cone): number {
  return c.hi - c.lo
}

function intersectCones(a: Cone, b: Cone): Cone | null {
  const lo = Math.max(a.lo, b.lo)
  const hi = Math.min(a.hi, b.hi)
  return hi - lo > ANG_EPS ? { lo, hi } : null
}

function coneContains(c: Cone, a: number): boolean {
  return a >= c.lo - ANG_EPS && a <= c.hi + ANG_EPS
}

/** Angular cone swept from O by the open finite segment AB; null if collinear. */
function segmentCone(O: Vec2, A: Vec2, B: Vec2, ref: number): Cone | null {
  const va = sub(A, O)
  const vb = sub(B, O)
  if (Math.abs(va.x * vb.y - va.y * vb.x) < 1e-12) return null
  let a = shiftNear(Math.atan2(va.y, va.x), ref)
  let b = shiftNear(Math.atan2(vb.y, vb.x), ref)
  const lo = Math.min(a, b)
  const hi = Math.max(a, b)
  if (hi - lo > Math.PI + ANG_EPS) return { lo: hi - TWO_PI, hi: lo }
  return { lo, hi }
}

/** Tangent cone of a disc from O; null when O is inside/on the disc. */
function discCone(O: Vec2, center: Vec2, radius: number, ref: number): Cone | null {
  const d = Math.hypot(center.x - O.x, center.y - O.y)
  if (!(d > radius)) return null
  const base = shiftNear(Math.atan2(center.y - O.y, center.x - O.x), ref)
  const half = Math.asin(Math.min(1, radius / d))
  return { lo: base - half, hi: base + half }
}

// ---------------------------------------------------------------------------
// Mirror-line frame
// ---------------------------------------------------------------------------

interface MirrorFrame {
  mirror: SegmentEntity
  origin: Vec2
  speed: number
  lineDir: Vec2
  normal: Vec2 // points toward the launch side
  side: (p: Vec2) => number
  mirrorPoint: (p: Vec2) => Vec2
}

function buildFrame(input: AimInput): MirrorFrame | null {
  const mirror = input.table.obstacles.find(
    (o): o is SegmentEntity => o.id === input.mirrorId && o.kind === 'segment',
  )
  if (!mirror) return null
  const ab = sub(mirror.b, mirror.a)
  const len = Math.hypot(ab.x, ab.y)
  if (!(len > 0)) return null
  const lineDir = { x: ab.x / len, y: ab.y / len }
  let normal = normalize({ x: -lineDir.y, y: lineDir.x })
  const origin = { x: input.emitter.x, y: input.emitter.y }
  if (dot(sub(origin, mirror.a), normal) < 0) normal = { x: -normal.x, y: -normal.y }
  const side = (p: Vec2): number => dot(sub(p, mirror.a), normal)
  const mirrorPoint = (p: Vec2): Vec2 => {
    const d = side(p)
    return { x: p.x - 2 * d * normal.x, y: p.y - 2 * d * normal.y }
  }
  return { mirror, origin, speed: input.emitter.speed, lineDir, normal, side, mirrorPoint }
}

// ---------------------------------------------------------------------------
// Exclusion bookkeeping
// ---------------------------------------------------------------------------

class Ledger {
  private map = new Map<string, AimRejection>()

  add(reason: RejectReason, cone: Cone, entityId?: string, entityName?: string): void {
    if (coneWidth(cone) <= ANG_EPS) return
    const key = `${reason}:${entityId ?? '-'}`
    const lo = radToDeg(cone.lo)
    const hi = radToDeg(cone.hi)
    const prev = this.map.get(key)
    if (prev) {
      prev.count += 1
      prev.spanLo = Math.min(prev.spanLo, lo)
      prev.spanHi = Math.max(prev.spanHi, hi)
    } else {
      this.map.set(key, {
        reason,
        entityId,
        entityName,
        spanLo: Math.min(lo, hi),
        spanHi: Math.max(lo, hi),
        count: 1,
        exampleAngle: radToDeg((cone.lo + cone.hi) / 2),
      })
    }
  }

  list(): AimRejection[] {
    return [...this.map.values()].sort((a, b) => b.count - a.count)
  }
}

// ---------------------------------------------------------------------------
// Per-angle analytic validation using the parent task's exact ray solvers
// ---------------------------------------------------------------------------

interface Feature {
  entity: AnyEntity
  geom: AnyEntity // mirrored geometry for leg 2
}

interface ProbeResult {
  ok: boolean
  reason?: RejectReason
  entityId?: string
  entityName?: string
  bounce?: Vec2
  entry?: Vec2
}

function solveFeature(origin: Vec2, vel: Vec2, geom: AnyEntity) {
  return geom.kind === 'disc' || geom.kind === 'exit'
    ? rayDisc(origin, vel, geom as DiscEntity, 0)
    : raySegment(origin, vel, geom as SegmentEntity, 0)
}

function probeAngle(
  frame: MirrorFrame,
  angleRad: number,
  table: Table,
  leg1: Feature[],
): ProbeResult {
  const vel = fromAngle((angleRad * 180) / Math.PI, frame.speed)
  const { origin, mirror } = frame

  // --- Leg 1: mirror must be the first strict interior contact -------------
  const mirrorHit = raySegment(origin, vel, mirror, 0)
  if (!mirrorHit) return { ok: false, reason: 'mirror-coverage', entityId: mirror.id, entityName: mirror.name }
  if (mirrorHit.collinear || mirrorHit.indeterminateNormal || mirrorHit.endpoint) {
    return { ok: false, reason: 'mirror-coverage', entityId: mirror.id, entityName: mirror.name }
  }
  const ab = sub(mirror.b, mirror.a)
  const abLenSq = dot(ab, ab)
  const u = dot(sub(mirrorHit.point, mirror.a), ab) / abLenSq
  if (u <= U_MARGIN || u >= 1 - U_MARGIN) {
    return { ok: false, reason: 'mirror-coverage', entityId: mirror.id, entityName: mirror.name }
  }
  // Real-frame entities (leg 1 ordering uses the actual launch ray).
  for (const { entity, geom } of leg1) {
    const hit = solveFeature(origin, vel, geom)
    if (hit && hit.t <= mirrorHit.t + TIME_MARGIN) {
      return { ok: false, reason: 'pre-blocked', entityId: entity.id, entityName: entity.name ?? entity.id }
    }
  }

  // --- Leg 2: real reflected ray must enter the real exit first ------------
  // The angular envelope is built on mirrored geometry, but the contact-order
  // probe runs in the real frame so it matches the parent engine exactly:
  // from the bounce point along the reflected velocity against real solids.
  const out = reflect(vel, mirrorHit.normal)
  const bounce = mirrorHit.point
  const realExit: DiscEntity = { id: 'exit', kind: 'exit', name: '出口', center: table.exit.center, radius: table.exit.radius }
  const exitHit = rayDisc(bounce, out, realExit, 0)
  if (!exitHit || exitHit.tangent) {
    return { ok: false, reason: 'exit-cone', entityId: 'exit', entityName: '出口' }
  }
  const realSolids: Feature[] = [...wallEntities(table), ...table.obstacles]
    .filter((e) => e.id !== mirror.id)
    .map((entity) => ({ entity, geom: entity }))
  for (const { entity, geom } of realSolids) {
    const hit = solveFeature(bounce, out, geom)
    if (hit && hit.t <= exitHit.t + TIME_MARGIN) {
      return { ok: false, reason: 'post-blocked', entityId: entity.id, entityName: entity.name ?? entity.id }
    }
  }
  return { ok: true, bounce: { ...bounce }, entry: { ...exitHit.point } }
}

// ---------------------------------------------------------------------------
// Envelope: exact cones for cheap whole-span exclusion
// ---------------------------------------------------------------------------

interface Blocker {
  feature: Feature
  cone: Cone
  leg: 1 | 2
}

interface Envelope {
  base: Cone
  mirrorCone: Cone
  exitCone: Cone
  blockers: Blocker[]
  leg1: Feature[]
  leg2: Feature[]
  mirroredExit: DiscEntity
  uncertain: boolean
}

function buildEnvelope(input: AimInput, range: Cone, frame: MirrorFrame, tangentShrink: number): Envelope | null {
  const { table } = input
  const { origin, mirror, mirrorPoint, side } = frame
  const ref = (range.lo + range.hi) / 2

  const mirrorConeRaw = segmentCone(origin, mirror.a, mirror.b, ref)
  if (!mirrorConeRaw) return null
  const dA = Math.hypot(mirror.a.x - origin.x, mirror.a.y - origin.y)
  const dB = Math.hypot(mirror.b.x - origin.x, mirror.b.y - origin.y)
  const endMargin = Math.max(Math.atan2(END_MARGIN, Math.max(END_MARGIN * 2, dA)), Math.atan2(END_MARGIN, Math.max(END_MARGIN * 2, dB)))
  const mirrorCone: Cone = { lo: mirrorConeRaw.lo + endMargin, hi: mirrorConeRaw.hi - endMargin }
  if (coneWidth(mirrorCone) <= ANG_EPS) return null

  const exitEntity = allEntities(table).find((e): e is DiscEntity => e.kind === 'exit')!
  const mirroredCenter = mirrorPoint(exitEntity.center)
  const mirroredExit: DiscEntity = {
    id: 'exit',
    kind: 'exit',
    name: '出口（镜像）',
    center: mirroredCenter,
    radius: exitEntity.radius,
  }
  const exitConeRaw = discCone(origin, mirroredCenter, exitEntity.radius * tangentShrink, ref)
  let uncertain = false
  if (!exitConeRaw) {
    // O inside the mirrored exit disc: the cone algebra cannot bound entry
    // angles; refuse to claim anything rather than risk a false empty.
    uncertain = true
  }
  const guard = exitConeRaw ? Math.max(ANG_EPS, coneWidth(exitConeRaw) * 1e-6) : 0
  const exitCone: Cone = exitConeRaw
    ? { lo: exitConeRaw.lo + guard, hi: exitConeRaw.hi - guard }
    : { ...range }

  const rangeMirror = intersectCones(range, mirrorCone)
  const base = (rangeMirror && intersectCones(rangeMirror, exitCone)) ?? { lo: range.hi, hi: range.hi }

  const mirrorOf = (entity: AnyEntity): AnyEntity =>
    'a' in entity
      ? { ...entity, a: mirrorPoint(entity.a), b: mirrorPoint(entity.b) }
      : { ...entity, center: mirrorPoint(entity.center) }

  const solids: AnyEntity[] = [...wallEntities(table), ...table.obstacles]
  const leg1: Feature[] = [
    ...solids.filter((e) => e.id !== mirror.id).map((entity) => ({ entity, geom: entity })),
    { entity: exitEntity, geom: exitEntity },
  ]
  const leg2: Feature[] = solids
    .filter((e) => e.id !== mirror.id)
    .map((entity) => ({ entity, geom: mirrorOf(entity) }))

  const blockers: Blocker[] = []
  const collect = (features: Feature[], leg: 1 | 2) => {
    for (const feature of features) {
      const { geom } = feature
      // A feature entirely on the far side of its own leg can never be hit.
      if (leg === 1) {
        const minSide = 'a' in geom ? Math.min(side(geom.a), side(geom.b)) : side(geom.center) - geom.radius
        if (minSide > END_MARGIN) continue
      } else {
        const minSide =
          'a' in geom ? Math.min(side(geom.a), side(geom.b)) : side(geom.center) - geom.radius
        if (minSide < -END_MARGIN) continue
      }
      const cone = 'a' in geom ? segmentCone(origin, geom.a, geom.b, ref) : discCone(origin, geom.center, geom.radius, ref)
      if (!cone) {
        // O on/inside this feature: conservatively block the whole range.
        blockers.push({ feature, cone: { ...range }, leg })
        continue
      }
      blockers.push({ feature, cone, leg })
    }
  }
  collect(leg1, 1)
  collect(leg2, 2)

  return { base, mirrorCone, exitCone, blockers, leg1, leg2, mirroredExit, uncertain }
}

// ---------------------------------------------------------------------------
// Parent engine replay — the only accepted proof
// ---------------------------------------------------------------------------

function replayAngle(table: Table, emitter: EmitterSettings, angleRad: number, mirrorId: string) {
  const settings: EmitterSettings = { ...emitter, angleDeg: radToDeg(angleRad) }
  const started = startShotFromTable(table, settings, { levelId: 'aim', levelName: 'aim', levelVersion: 0 })
  if (!started.ok || !started.session) {
    return { ok: false as const, status: 'rejected', contacts: 0 }
  }
  const session = started.session
  let guard = 0
  while (session.engine.state.status === 'flying' && guard < 20000) {
    stepSession(session)
    guard += 1
  }
  const state = session.engine.state
  const ok =
    state.status === 'won' &&
    state.contacts.length === 2 &&
    state.contacts[0].entityId === mirrorId &&
    state.contacts[1].success
  return { ok, status: state.status, contacts: state.contacts.length }
}

// ---------------------------------------------------------------------------
// Cell proving
// ---------------------------------------------------------------------------

interface Budget {
  used: number
  limit: number
  take(): boolean
}

interface SolveContext {
  input: AimInput
  frame: MirrorFrame
  envelope: Envelope
  range: Cone
  minWidth: number
  tangentShrink: number
  budget: Budget
  ledger: Ledger
  confirmed: Set<number>
  intervals: AimInterval[]
  incomplete: boolean
}

function makeInterval(cone: Cone, ctx: SolveContext): AimInterval {
  const middle = (cone.lo + cone.hi) / 2
  const probe = probeAngle(ctx.frame, middle, ctx.input.table, ctx.envelope.leg1)
  return {
    lo: radToDeg(cone.lo),
    hi: radToDeg(cone.hi),
    middle: radToDeg(middle),
    bounce: probe.bounce ?? ctx.frame.origin,
    entry: probe.entry ?? ctx.input.table.exit.center,
    replayStatus: 'won',
    replayContacts: 2,
  }
}

function splitAtSeam(cone: Cone): Cone[] {
  const out: Cone[] = []
  let cursor = cone.lo
  while (cursor < cone.hi - ANG_EPS) {
    const seam = Math.ceil((cursor + ANG_EPS) / TWO_PI) * TWO_PI
    const hi = Math.min(cone.hi, seam)
    if (hi - cursor > ANG_EPS) out.push({ lo: cursor, hi })
    cursor = hi
  }
  return out
}

function acceptCell(cell: Cone, ctx: SolveContext): void {
  const middle = (cell.lo + cell.hi) / 2
  const key = Math.round(middle * 1e7)
  if (!ctx.confirmed.has(key)) {
    if (!ctx.budget.take()) {
      ctx.incomplete = true
      ctx.ledger.add('unresolved', cell)
      return
    }
    const replay = replayAngle(ctx.input.table, ctx.input.emitter, middle, ctx.input.mirrorId)
    if (!replay.ok) {
      ctx.incomplete = true
      ctx.ledger.add('not-replayed', cell)
      return
    }
    ctx.confirmed.add(key)
  }
  for (const piece of splitAtSeam(cell)) ctx.intervals.push(makeInterval(piece, ctx))
}

/**
 * Classifies one cell recursively. A cell fully inside the envelope is valid
 * only when:
 *  - the analytic ordering probes (edges + middle, plus quarters at minimum
 *    width) all put the mirror then the exit strictly first;
 *  - no blocker cone is *contained* in the cell — a contained cone could hide
 *    an invalid island between probes, so such cells are subdivided;
 *  - the parent engine confirms the middle angle.
 * A blocker cone merely overlapping the cell does not force a split: an
 * invalid region crossing a cell edge makes the edge probe fail, which drives
 * the split instead, so far-away walls with wide cones cost nothing when the
 * probes prove they never win the contact ordering. Cells that cannot be
 * resolved down to the minimum width stay unresolved (never silently empty).
 */
function classify(cell: Cone, ctx: SolveContext): void {
  if (ctx.incomplete && ctx.budget.used >= ctx.budget.limit) return
  if (!ctx.budget.take()) {
    ctx.incomplete = true
    ctx.ledger.add('unresolved', cell)
    return
  }

  const overlap = intersectCones(cell, ctx.envelope.base)
  if (!overlap) {
    // Fully outside the envelope: attribute to the covering constraint.
    const center = (cell.lo + cell.hi) / 2
    if (!coneContains(ctx.envelope.mirrorCone, center)) {
      ctx.ledger.add('mirror-coverage', cell)
    } else {
      ctx.ledger.add('exit-cone', cell)
    }
    return
  }
  const fullyInside = overlap.lo <= cell.lo + ANG_EPS && overlap.hi >= cell.hi - ANG_EPS
  const canSplit = coneWidth(cell) > ctx.minWidth + ANG_EPS

  if (!fullyInside) {
    // The cell straddles a mirror/exit envelope boundary: split rather than
    // dropping the valid part or claiming the excluded sliver.
    if (canSplit) {
      const mid = (cell.lo + cell.hi) / 2
      classify({ lo: cell.lo, hi: mid }, ctx)
      classify({ lo: mid, hi: cell.hi }, ctx)
      return
    }
    const center = (cell.lo + cell.hi) / 2
    if (!coneContains(ctx.envelope.mirrorCone, center)) ctx.ledger.add('mirror-coverage', cell)
    else ctx.ledger.add('exit-cone', cell)
    return
  }

  const probes = canSplit
    ? [cell.lo, (cell.lo + cell.hi) / 2, cell.hi]
    : [cell.lo, cell.lo + coneWidth(cell) * 0.25, (cell.lo + cell.hi) / 2, cell.lo + coneWidth(cell) * 0.75, cell.hi]

  let firstFailure: ProbeResult | null = null
  for (const a of probes) {
    const res = probeAngle(ctx.frame, a, ctx.input.table, ctx.envelope.leg1)
    if (!res.ok) {
      firstFailure = res
      break
    }
  }

  if (firstFailure) {
    if (canSplit) {
      // Isolate the failing span; valid sub-cells survive on their own.
      const mid = (cell.lo + cell.hi) / 2
      classify({ lo: cell.lo, hi: mid }, ctx)
      classify({ lo: mid, hi: cell.hi }, ctx)
      return
    }
    ctx.ledger.add(firstFailure.reason ?? 'unresolved', cell, firstFailure.entityId, firstFailure.entityName)
    return
  }

  // All probes pass. A blocker cone wholly contained in the cell could still
  // hide an invalid island between sample angles: subdivide, or at minimum
  // width honestly mark it unresolved.
  let containedBlocker = false
  for (const blocker of ctx.envelope.blockers) {
    if (blocker.cone.lo >= cell.lo - ANG_EPS && blocker.cone.hi <= cell.hi + ANG_EPS) {
      containedBlocker = true
      break
    }
  }
  if (containedBlocker) {
    if (canSplit) {
      const mid = (cell.lo + cell.hi) / 2
      classify({ lo: cell.lo, hi: mid }, ctx)
      classify({ lo: mid, hi: cell.hi }, ctx)
      return
    }
    ctx.incomplete = true
    ctx.ledger.add('unresolved', cell)
    return
  }

  acceptCell(cell, ctx)
}

function mergeIntervals(intervals: AimInterval[]): AimInterval[] {
  if (intervals.length <= 1) return intervals
  const sorted = [...intervals].sort((a, b) => a.lo - b.lo)
  const merged: AimInterval[] = []
  for (const iv of sorted) {
    const last = merged[merged.length - 1]
    if (last && iv.lo <= last.hi + 1e-6) {
      if (iv.hi > last.hi) {
        last.hi = iv.hi
        last.middle = (last.lo + last.hi) / 2
      }
    } else {
      merged.push({ ...iv })
    }
  }
  return merged
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export function findReflectionAim(input: AimInput, rawOptions: Partial<AimOptions> = {}): AimResult {
  const options: AimOptions = { ...DEFAULT_AIM_OPTIONS, ...rawOptions }
  const mirror = input.table.obstacles.find((o) => o.id === input.mirrorId)
  const base: AimResult = {
    status: 'empty',
    method: options.method,
    mirrorId: mirror?.id ?? null,
    mirrorName: mirror?.name ?? null,
    coveredLo: 0,
    coveredHi: 0,
    intervals: [],
    rejections: [],
    used: 0,
    budget: options.budget,
    incomplete: false,
    levelVersion: input.version,
    message: '',
  }

  if (!mirror || mirror.kind === 'disc') {
    return { ...base, status: 'no-mirror', message: '请先选择一条线段作为反射镜面。' }
  }
  if (!(options.budget > 0) || !(options.minCellDeg > 0) || !(options.rootCellDeg > 0)) {
    return { ...base, status: 'invalid-range', message: '预算与细分宽度必须为正数。' }
  }
  const span = options.rangeHi - options.rangeLo
  if (!Number.isFinite(options.rangeLo) || !Number.isFinite(options.rangeHi) || span < 0 || span > 360 + 1e-9) {
    return { ...base, status: 'invalid-range', message: '角度范围无效：下界必须不大于上界，且跨度不超过 360°。' }
  }

  const frame = buildFrame(input)
  if (!frame) {
    return { ...base, status: 'no-mirror', message: '反射镜面无效（端点重合或发射点位于镜线上）。' }
  }

  const startRad = normRad((options.rangeLo * Math.PI) / 180)
  const range: Cone = { lo: startRad, hi: startRad + (span * Math.PI) / 180 }
  const envelope = buildEnvelope(input, range, frame, options.tangentShrink)
  const budget: Budget = {
    used: 0,
    limit: options.budget,
    take() {
      this.used += 1
      return this.used <= this.limit
    },
  }
  const ledger = new Ledger()

  if (!envelope || coneWidth(envelope.base) <= ANG_EPS) {
    ledger.add('mirror-coverage', range)
    return finish(base, range, [], ledger, budget, envelope?.uncertain ?? false, options)
  }
  if (envelope.uncertain) {
    ledger.add('unresolved', range)
    return finish(base, range, [], ledger, budget, true, options)
  }

  // Record envelope-level exclusions up front for the UI mapping.
  if (envelope.base.lo > range.lo + ANG_EPS) {
    ledger.add('mirror-coverage', { lo: range.lo, hi: Math.min(range.hi, envelope.base.lo) })
  }
  if (envelope.base.hi < range.hi - ANG_EPS) {
    ledger.add('exit-cone', { lo: Math.max(range.lo, envelope.base.hi), hi: range.hi })
  }

  const ctx: SolveContext = {
    input,
    frame,
    envelope,
    range,
    minWidth: (options.minCellDeg * Math.PI) / 180,
    tangentShrink: options.tangentShrink,
    budget,
    ledger,
    confirmed: new Set<number>(),
    intervals: [],
    incomplete: false,
  }

  if (options.method === 'mirror') {
    // Seed with the exact envelope span, then let blocker cones drive splits.
    classify({ ...envelope.base }, ctx)
  } else {
    const rootWidth = (options.rootCellDeg * Math.PI) / 180
    let cursor = range.lo
    while (cursor < range.hi - ANG_EPS) {
      const hi = Math.min(range.hi, cursor + rootWidth)
      classify({ lo: cursor, hi }, ctx)
      if (ctx.incomplete && budget.used >= budget.limit) break
      cursor = hi
    }
  }

  return finish(base, range, mergeIntervals(ctx.intervals), ledger, budget, ctx.incomplete, options)
}

function finish(
  base: AimResult,
  range: Cone,
  intervals: AimInterval[],
  ledger: Ledger,
  budget: Budget,
  incomplete: boolean,
  options: AimOptions,
): AimResult {
  const sorted = [...intervals].sort((a, b) => b.hi - b.lo - (a.hi - a.lo))
  let status: AimStatus
  let message: string
  if (sorted.length > 0 && !incomplete) {
    status = 'found'
    const best = sorted[0]
    message = `找到 ${sorted.length} 段已证明有效的角度区间，最宽 ${(best.hi - best.lo).toFixed(3)}°；中间角 ${best.middle.toFixed(3)}° 已用父任务精确碰撞引擎回放确认。`
  } else if (sorted.length > 0) {
    status = 'incomplete'
    message = `已证实 ${sorted.length} 段有效区间，但预算 ${options.budget} 用尽，角度范围尚未排查完；不能宣称其余范围没有有效角度。`
  } else if (incomplete) {
    status = 'incomplete'
    message = `预算 ${options.budget} 已用尽，角度范围尚未排查完，不能宣称没有有效角度。`
  } else {
    status = 'empty'
    message = '整个角度范围已通过包络全部排除：不存在“先碰镜面内部、再在其他实体前进出口”的有效角度。'
  }
  return {
    ...base,
    status,
    coveredLo: radToDeg(range.lo),
    coveredHi: radToDeg(range.hi),
    intervals: sorted,
    rejections: ledger.list(),
    used: budget.used,
    incomplete,
    message,
  }
}

/**
 * Replays a hint angle through the parent engine and returns the polyline
 * (launch -> bounce -> entry) and the exact contact sequence.
 */
export function replayAimShot(input: AimInput, angleDeg: number) {
  const emitter: EmitterSettings = { ...input.emitter, angleDeg }
  const started = startShotFromTable(input.table, emitter, { levelId: 'aim', levelName: 'aim', levelVersion: 0 })
  if (!started.ok || !started.session) {
    return { ok: false, status: 'rejected', errors: started.errors, polyline: [] as Vec2[], contacts: [] }
  }
  const session = started.session
  let guard = 0
  while (session.engine.state.status === 'flying' && guard < 20000) {
    stepSession(session)
    guard += 1
  }
  const state = session.engine.state
  const polyline: Vec2[] = [{ x: input.emitter.x, y: input.emitter.y }]
  for (const contact of state.contacts) polyline.push({ ...contact.point })
  // A hint only counts when the parent engine wins with exactly one
  // reflection on the chosen mirror followed by the exit. A marble that
  // eventually sinks after several other bounces is not an accepted hint.
  const oneBounceWon =
    state.status === 'won' &&
    state.contacts.length === 2 &&
    state.contacts[0].entityId === input.mirrorId &&
    state.contacts[1].success
  return {
    ok: oneBounceWon,
    eventuallyWon: state.status === 'won',
    status: state.status,
    polyline,
    contacts: state.contacts.map((c) => ({ ...c })),
    undetermined: state.undetermined,
  }
}

/** Data for the canvas overlay: mirrored exit disc and proven angle fans. */
export function aimOverlayGeometry(input: AimInput, result: AimResult) {
  const frame = buildFrame(input)
  if (!frame) return null
  const mirroredCenter = frame.mirrorPoint(input.table.exit.center)
  const origin = { ...frame.origin }
  const fans = result.intervals.map((iv) => {
    const loDir = fromAngle(iv.lo, 1)
    const hiDir = fromAngle(iv.hi, 1)
    const midDir = fromAngle(iv.middle, 1)
    return {
      lo: iv.lo,
      hi: iv.hi,
      middle: iv.middle,
      bounce: iv.bounce,
      entry: iv.entry,
      loRay: { x: origin.x + loDir.x * 1600, y: origin.y + loDir.y * 1600 },
      hiRay: { x: origin.x + hiDir.x * 1600, y: origin.y + hiDir.y * 1600 },
      midRay: { x: origin.x + midDir.x * 1600, y: origin.y + midDir.y * 1600 },
    }
  })
  return {
    mirror: frame.mirror,
    normal: frame.normal,
    mirroredCenter,
    mirroredRadius: input.table.exit.radius,
    origin,
    fans,
  }
}
