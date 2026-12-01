import type { Level } from '../physics/types'
import { isSegmentEntity } from '../physics/types'
import type { AimMethod, AimOptions, AimResult } from '../physics/aim'
import { NumberField } from './fields'

interface AimCardProps {
  level: Level
  mirrorId: string | null
  options: AimOptions
  result: AimResult | null
  replay: { angle: number; ok: boolean; status: string; version: number } | null
  stale: boolean
  onSetMirror: (id: string | null) => void
  onUpdateOptions: (patch: Partial<AimOptions>) => void
  onRun: () => void
  onReplay: (angle: number) => void
  onApplyAngle: (angle: number) => void
  onClear: () => void
}

const REASON_LABEL: Record<string, string> = {
  'mirror-coverage': '未命中镜面内部（含端点/擦边）',
  'exit-cone': '反射后无法非切向进入出口',
  'pre-blocked': '前段被其他实体先碰到',
  'post-blocked': '后段被其他实体先碰到',
  'not-replayed': '父任务引擎回放未确认',
  unresolved: '预算耗尽的未决角单元',
}

export function AimCard(props: AimCardProps) {
  const { level, mirrorId, options, result, replay, stale } = props
  const segments = level.table.obstacles.filter(isSegmentEntity)

  return (
    <section className="card aim-card">
      <div className="card-head">
        <h2>一次反射瞄准</h2>
        {result && (
          <span className={`pill ${result.status === 'found' ? 'ok' : result.status === 'incomplete' ? 'warn' : 'cool'}`}>
            {statusLabel(result.status)}
          </span>
        )}
      </div>
      <div className="card-body">
        <div className="field">
          <label>
            <span>反射镜面（恰好反射一次的线段）</span>
          </label>
          <select
            value={mirrorId ?? ''}
            onChange={(e) => props.onSetMirror(e.target.value || null)}
            style={{ fontFamily: 'inherit' }}
          >
            <option value="">— 请选择线段 —</option>
            {segments.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name ?? s.id}（{s.a.x.toFixed(0)},{s.a.y.toFixed(0)} → {s.b.x.toFixed(0)},{s.b.y.toFixed(0)}）
              </option>
            ))}
          </select>
          {segments.length === 0 && <div className="reason">桌面还没有线段，先新增一条作为镜面。</div>}
        </div>

        <div className="field">
          <label>
            <span>搜索方法</span>
            <span className="tiny">镜像法少试方向 / 区间法保守细分</span>
          </label>
          <div className="segmented">
            <button
              className={options.method === 'mirror' ? 'active' : ''}
              onClick={() => props.onUpdateOptions({ method: 'mirror' as AimMethod })}
            >
              镜像法
            </button>
            <button
              className={options.method === 'sweep' ? 'active' : ''}
              onClick={() => props.onUpdateOptions({ method: 'sweep' as AimMethod })}
            >
              区间细分
            </button>
          </div>
        </div>

        <div className="field-grid">
          <NumberField label="角度下界" value={options.rangeLo} step={5} onChange={(v) => props.onUpdateOptions({ rangeLo: v })} unit="deg" />
          <NumberField label="角度上界" value={options.rangeHi} step={5} onChange={(v) => props.onUpdateOptions({ rangeHi: v })} unit="deg" />
          <NumberField label="预算" value={options.budget} step={500} min={1} onChange={(v) => props.onUpdateOptions({ budget: Math.round(v) })} unit="次" />
          <NumberField
            label={options.method === 'sweep' ? '初始细分' : '最小角宽'}
            value={options.method === 'sweep' ? options.rootCellDeg : options.minCellDeg}
            step={0.1}
            min={0.0001}
            onChange={(v) =>
              props.onUpdateOptions(options.method === 'sweep' ? { rootCellDeg: v } : { minCellDeg: v })
            }
            unit="deg"
          />
        </div>

        <div className="hrow">
          <button className="btn small primary" disabled={!mirrorId} onClick={props.onRun}>
            搜索试射提示
          </button>
          <button className="btn small ghost" disabled={!result} onClick={props.onClear}>
            清除提示
          </button>
        </div>

        {stale && (
          <div className="reason">
            <b>提示已过期：</b>求解后桌面几何（镜面、障碍、出口、发射点或速度）发生变化。请重新搜索；当前回放仍可查看但不再保证命中。
          </div>
        )}

        {result && (
          <>
            <div className="tiny">
              已排查 {result.coveredLo.toFixed(2)}°–{result.coveredHi.toFixed(2)}° · 用量 {result.used}/{result.budget}
              {result.incomplete ? ' · 未完成' : ' · 全范围已排除完毕'}
            </div>
            <div className="help">{result.message}</div>

            {result.intervals.length > 0 && (
              <div className="contact-list" style={{ maxHeight: 200 }}>
                {result.intervals.map((iv, i) => (
                  <div key={i} className="contact success">
                    <span className="idx">#{i + 1}</span>
                    <div className="who">
                      <b>
                        有效区间 {iv.lo.toFixed(3)}° – {iv.hi.toFixed(3)}°（宽 {(iv.hi - iv.lo).toFixed(3)}°）
                      </b>
                      <span>
                        中间角 {iv.middle.toFixed(3)}° · 反射点 ({iv.bounce.x.toFixed(2)}, {iv.bounce.y.toFixed(2)})
                      </span>
                      <span>
                        进入点 ({iv.entry.x.toFixed(2)}, {iv.entry.y.toFixed(2)}) · 引擎回放 {iv.replayStatus}
                      </span>
                    </div>
                    <span className="t">
                      <button
                        className="btn small"
                        title="用父任务精确碰撞引擎完整回放这一球"
                        onClick={() => props.onReplay(iv.middle)}
                      >
                        回放
                      </button>
                      <button
                        className="btn small primary"
                        style={{ marginTop: 4 }}
                        title="只把中间角填入发射角，不修改桌面任何实体"
                        onClick={() => props.onApplyAngle(iv.middle)}
                      >
                        填入角度
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            )}

            {replay && (
              <div className={replay.ok ? 'help' : 'reason'}>
                {replay.ok
                  ? `回放确认：角度 ${replay.angle.toFixed(3)}° 恰好一次镜面反射后进入出口（父任务引擎，2 次接触）。`
                  : `回放未通过：角度 ${replay.angle.toFixed(3)}° 引擎状态 ${replay.status}，该候选不能标为成功。`}
              </div>
            )}

            {result.rejections.length > 0 && (
              <>
                <div className="section-title">被排除的角范围与对应障碍</div>
                <div className="cand-list">
                  {result.rejections.slice(0, 8).map((r, i) => (
                    <div key={i} className="cand">
                      <b>{REASON_LABEL[r.reason] ?? r.reason}</b>
                      <span>{r.entityName ?? '镜面/出口约束'}</span>
                      <span>
                        {r.spanLo.toFixed(2)}°–{r.spanHi.toFixed(2)}°
                      </span>
                      <span>×{r.count}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </>
        )}
        <div className="tiny">
          提示只在能证明整个非零宽度角区间有效时给出；擦边、端点与同刻接触一律拒绝。预算用尽显示“未完成”，只有全范围排除才报告无有效角度。
        </div>
      </div>
    </section>
  )
}

function statusLabel(status: AimResult['status']): string {
  switch (status) {
    case 'found':
      return '已找到'
    case 'empty':
      return '全范围无解'
    case 'incomplete':
      return '未完成'
    case 'no-mirror':
      return '缺镜面'
    case 'invalid-range':
      return '范围无效'
  }
}
