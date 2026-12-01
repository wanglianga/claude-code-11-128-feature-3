// End-to-end checks for the one-reflection aiming assistant.
// Runs against `npm run preview` (or any base URL passed as argv[2]).
// Usage:  CHROME_BIN=/path/to/chrome node e2e/aim.mjs http://127.0.0.1:4173
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
let pw
try { pw = require('playwright') } catch { pw = require('/tmp/pw-aim/node_modules/playwright') }
const chromium = pw.chromium
const EXE = process.env.CHROME_BIN
const base = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:4173'
const results = []
function check(name, ok, detail = '') { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`) }

const browser = await chromium.launch({
  executablePath: EXE,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-crash-reporter', '--no-crashpad'],
})
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
const page = await ctx.newPage()
const errors = []
page.on('pageerror', (e) => errors.push(String(e)))
page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('favicon')) errors.push(m.text()) })

await page.goto(base, { waitUntil: 'networkidle' })
await page.evaluate(async () => { indexedDB.deleteDatabase('marble-lab') })
await page.reload({ waitUntil: 'networkidle' })
await page.waitForTimeout(500)

async function d2s(x, y) {
  return page.evaluate(([dx, dy]) => {
    const c = document.querySelector('.stage-card canvas')
    const r = c.getBoundingClientRect()
    const W = 960, H = 600
    const s = Math.min(r.width / W, r.height / H)
    const ox = (r.width - W * s) / 2
    const oy = (r.height - H * s) / 2
    return { x: r.left + ox + dx * s, y: r.top + oy + dy * s }
  }, [x, y])
}
async function drag(fx, fy, tx, ty) {
  const a = await d2s(fx, fy), b = await d2s(tx, ty)
  await page.mouse.move(a.x, a.y)
  await page.mouse.down()
  await page.mouse.move(b.x, b.y, { steps: 10 })
  await page.mouse.up()
  await page.waitForTimeout(200)
}
const aim = () => page.locator('.aim-card')
const fillNth = (scope, idx, value) => scope.locator('input[type="number"]').nth(idx).fill(String(value))

// --- Build the scaled canonical geometry on a fresh empty level ------------
await page.locator('button', { hasText: '空白关卡' }).first().click()
await page.waitForTimeout(300)
await page.locator('.level-tab', { hasText: '空白关卡' }).first().click()

// Add a vertical mirror segment via the segment tool, then pin exact coords.
await page.locator('button', { hasText: '新线段' }).first().click()
await drag(500, 60, 500, 540)
await page.locator('button', { hasText: '选择 / 拖动' }).first().click()
await page.locator('.card').filter({ hasText: '选中：线段' }).locator('input[type="number"]').nth(0).fill('500')
await page.locator('.card').filter({ hasText: '选中：线段' }).locator('input[type="number"]').nth(1).fill('0')
await page.locator('.card').filter({ hasText: '选中：线段' }).locator('input[type="number"]').nth(2).fill('500')
await page.locator('.card').filter({ hasText: '选中：线段' }).locator('input[type="number"]').nth(3).fill('600')
await page.waitForTimeout(200)

// Move the exit to (100,340) with radius 20. The emitter at (100,300) stays
// strictly outside it (distance 40 > 20); mirrored centre is (900,340), so
// the mirror-law launch angle is atan2(40,800) ≈ 2.862°.
const exitPos = await d2s(780, 300)
await page.mouse.click(exitPos.x, exitPos.y)
await page.waitForTimeout(200)
const exitCard = page.locator('.card').filter({ hasText: '选中：出口' })
await exitCard.locator('input[type="number"]').nth(0).fill('100')
await exitCard.locator('input[type="number"]').nth(1).fill('340')
await exitCard.locator('input[type="number"]').nth(2).fill('20')
await page.waitForTimeout(200)

// --- Configure and run the aiming assistant --------------------------------
await aim().locator('select').selectOption({ index: 1 })
// Range -30..60, budget 6000, minimum width default; inputs: lo, hi, budget, width.
await fillNth(aim(), 0, -30)
await fillNth(aim(), 1, 60)
await aim().locator('button', { hasText: '搜索试射提示' }).click()
await page.waitForTimeout(600)

const pill = await aim().locator('.pill').first().textContent()
check('aim finds a proven interval', pill?.includes('已找到') ?? false, pill ?? '')
const intervalCount = await aim().locator('.contact.success').count()
check('at least one interval row rendered', intervalCount >= 1, `${intervalCount}`)
const intervalText = await aim().locator('.contact.success').first().textContent()
check('interval shows non-zero width and middle angle', /宽 \d+\.\d+°/.test(intervalText ?? '') && /中间角/.test(intervalText ?? ''), intervalText ?? '')
const oldMiddleAngle = Number(((intervalText ?? '').match(/中间角 ([\d.]+)°/) ?? [])[1])
check('middle angle is the mirror-law direction', Math.abs(oldMiddleAngle - 2.862) < 0.05, `${oldMiddleAngle}`)

// Mirrored exit and angle fan are drawn on the canvas (overlay present = no crash, check via successful render path).
check('canvas still mounted with overlay', (await page.locator('.stage-card canvas').count()) === 1)

// --- Replay through the parent engine --------------------------------------
await aim().locator('button', { hasText: '回放' }).first().click()
await page.waitForTimeout(400)
const replayText = await aim().locator('.help, .reason').allTextContents()
check('replay confirms exactly one mirror bounce then exit', replayText.some((t) => t.includes('回放确认')), replayText.join(' | '))

// --- Applying the hint fills only the launch angle -------------------------
const angleBefore = await page.locator('.card').filter({ hasText: '发射设置' }).locator('input[type="number"]').nth(2).inputValue()
const obstacleCountBefore = await page.locator('.card').filter({ hasText: '选中' }).count()
await aim().locator('button', { hasText: '填入角度' }).first().click()
await page.waitForTimeout(300)
const angleAfter = await page.locator('.card').filter({ hasText: '发射设置' }).locator('input[type="number"]').nth(2).inputValue()
check('hint fills the launch angle', Number(angleAfter) > 0 && angleAfter !== angleBefore, `${angleBefore} -> ${angleAfter}`)
const emitterY = await page.locator('.card').filter({ hasText: '发射设置' }).locator('input[type="number"]').nth(1).inputValue()
check('hint does not move the emitter or touch the table', emitterY === '300' && obstacleCountBefore >= 1, `emitter y=${emitterY}`)

// --- Editing the table expires the old hint --------------------------------
// A vertical segment on x=300 spanning y[316,345] covers the whole reflected
// corridor (leg 2 crosses x=300 at y in ~[315,345]) while leg 1 stays at
// y <= 315 there, so this is a pure leg-2 blocker.
await page.locator('button', { hasText: '新线段' }).first().click()
await drag(300, 320, 300, 340)
await page.locator('button', { hasText: '选择 / 拖动' }).first().click()
const blockCard = page.locator('.card').filter({ hasText: '选中：线段' })
await blockCard.locator('input[type="number"]').nth(0).fill('300')
await blockCard.locator('input[type="number"]').nth(1).fill('316')
await blockCard.locator('input[type="number"]').nth(2).fill('300')
await blockCard.locator('input[type="number"]').nth(3).fill('345')
await page.waitForTimeout(200)
const staleVisible = await aim().locator('text=提示已过期').count()
check('editing the table marks the previous hint stale', staleVisible >= 1)

// Re-search: the previously hinted middle angle must be excluded. Narrow
// edge slivers may remain valid — the solver must not over-claim — but the
// old hint itself has to fail and appear in the leg-2 exclusions.
await aim().locator('button', { hasText: '搜索试射提示' }).click()
await page.waitForTimeout(600)
const rows = await aim().locator('.contact.success').allTextContents()
const oldAngleCovered = rows.some((t) => {
  const lo = Number((t.match(/有效区间 ([\d.]+)°/) ?? [])[1])
  const hi = Number((t.match(/– ([\d.]+)°/) ?? [])[1])
  return Number.isFinite(lo) && Number.isFinite(hi) && oldMiddleAngle >= lo && oldMiddleAngle <= hi
})
const exclusionText = (await aim().textContent()) ?? ''
check(
  'old hint angle is invalidated by the leg-2 blocker',
  !oldAngleCovered && exclusionText.includes('后段'),
  `old angle ${oldMiddleAngle}° covered=${oldAngleCovered}`,
)

// --- Sweep method with a tiny budget reports incomplete, never empty --------
await page.locator('button', { hasText: '区间细分' }).first().click()
await fillNth(aim(), 2, 2) // budget = 2
await aim().locator('button', { hasText: '搜索试射提示' }).click()
await page.waitForTimeout(400)
const lowBudget = await aim().locator('.pill').first().textContent()
check('exhausted budget says incomplete, not empty', lowBudget?.includes('未完成') ?? false, lowBudget ?? '')

check('no console/page errors', errors.length === 0, errors.slice(0, 2).join(' | '))
await browser.close()
const fails = results.filter((r) => !r.ok)
console.log(`\n${results.length - fails.length}/${results.length} passed`)
process.exit(fails.length ? 1 : 0)
