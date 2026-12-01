# 内部 API 说明

本项目仅为浏览器前端，不暴露 HTTP API，因此**不提供 OpenAPI/Swagger 文档**（约束要求：仅当项目类型为“后端”时提供）。作为参考，下列是前端内部的关键接口（TypeScript）：

## 物理引擎（src/physics）

```ts
// 创建一局（冻结桌面副本）
function startShot(opts: { level: Level; emitter?: EmitterSettings; options?: Partial<EngineOptions> }): StartShotResult

// 从冻结桌面重开
function restartShot(session: ShotSession, options?: Partial<EngineOptions>): StartShotResult

// 固定物理步长推进一次
function stepSession(session: ShotSession): { contact: ContactRecord | null; undetermined: UndeterminedInfo | null }

// 引擎层：任意 dt（秒）推进；接触在精确时刻解析
function advanceBy(engine: Engine, dt: number): AdvanceResult

// 精确求交查询（宽相 -> 精确求交），返回最近接触或未定信息
function findNextContact(table: Table, state: SimState, index: BroadPhaseIndex): NextContactResult

// 发射校验（实体内/边界拒绝；出口内/边界直接成功）
function validateLaunch(table: Table, pos: Vec2, vel: Vec2): { ok: boolean; errors: string[]; startsInExit: boolean }

// 存档 / 恢复
function makeSave(session: ShotSession, label: string, createdAt: number): SaveRecord
function restoreSession(save: SaveRecord, phase: PlayPhase): ShotSession

// 宽相对比
function compareBroadPhases(level: Level, options?: Partial<EngineOptions>): ComparisonReport
```

## 一次反射瞄准（src/physics/aim.ts）

```ts
type AimMethod = 'mirror' | 'sweep'

interface AimOptions {
  method: AimMethod
  rangeLo: number      // 允许角下界（度，可负、可超过 360）
  rangeHi: number      // 允许角上界
  budget: number       // 最大单元访问 + 引擎回放次数
  minCellDeg: number   // 细分最小角宽（度）
  rootCellDeg: number  // 区间法初始单元角宽（度）
  tangentShrink: number // 出口切锥保护带（半径比例）
}

// 搜索“先碰镜面内部、再在其他实体前进出口”的已证明有效角区间。
// 只在整个非零宽度区间可证明时返回；预算尽返回 incomplete，全范围排除才 empty。
function findReflectionAim(input: AimInput, options?: Partial<AimOptions>): AimResult

// 用父任务精确碰撞引擎完整回放某一候选角；ok 仅当恰好一次镜面反射后进出口
function replayAimShot(input: AimInput, angleDeg: number): {
  ok: boolean
  eventuallyWon: boolean
  status: string
  polyline: Vec2[]
  contacts: ContactRecord[]
  undetermined: UndeterminedInfo | null
}

// 画布覆盖层数据：镜像出口圆盘、允许角扇形、前后段球路
function aimOverlayGeometry(input: AimInput, result: AimResult): AimOverlay | null
```

`AimResult` 关键字段：`status: 'found'|'empty'|'incomplete'|'no-mirror'|'invalid-range'`、
`intervals: AimInterval[]`（每个区间含 `lo/hi/middle/bounce/entry`，`middle` 已通过引擎回放）、
`rejections: AimRejection[]`（被排除角范围及对应障碍，原因分 `mirror-coverage/exit-cone/pre-blocked/post-blocked` 等）、
`used/budget/incomplete/levelVersion`（`levelVersion` 与几何签名配合，使求解后的改图能把提示标记为过期）。

有效性判定（与父任务引擎一致）：镜面命中点必须严格在有限线段内部（拒绝端点、共线/擦边）；
前段任何实体先于镜面接触即拒绝；后段任何实体先于出口接触即拒绝；接触时间差不满足严格裕量按同刻拒绝；
最终以父任务引擎回放（恰好 2 次接触：镜面反射 + 出口吸收）作为唯一成功证据。


## IndexedDB（src/storage）

```ts
loadProject(): Promise<Project | null>
storeProject(project: Project): Promise<void>
loadSaves(): Promise<SaveRecord[]>
putSave(save: SaveRecord): Promise<void>
getSave(id: string): Promise<SaveRecord | null>
deleteSave(id: string): Promise<void>
exportAll(): Promise<{ project: Project | null; saves: SaveRecord[] }>
```

## 数据格式摘要

- `Level`: `{ id, name, version, tag: 'direct'|'bank'|'dense', description, table, emitter }`
- `Table`: `{ width, height, exit: { center, radius }, obstacles: (Segment|Disc)[] }`
  - `Segment`: `{ id, kind: 'segment', a: {x,y}, b: {x,y} }`
  - `Disc`: `{ id, kind: 'disc', center: {x,y}, radius }`
- `EmitterSettings`: `{ x, y, angleDeg, speed }`
- `SimState`: `{ time, pos, vel, status, contacts[], nextContactIndex, undetermined, stats, skipEntityId, skipAtTime, skipWindow, startedInExit, limitReason }`
- `ContactRecord`: `{ index, time, entityId, entityKind, entityName, point, normal, incoming, outgoing, tangent, success, exactTests, broadPhaseCandidates }`
- `SaveRecord`: `{ id, createdAt, label, levelId, levelName, levelVersion, table, emitter, state, options, snapshotFrozen }`
