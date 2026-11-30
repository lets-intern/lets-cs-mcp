import { Hono, type Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { sign, verify } from 'hono/jwt'
import { safeEqual } from './auth.js'
import { sinceKst, todayKst } from './dates.js'
import { backfillQuestionDates, discardDraft, sendDraft, type Deps } from './reply.js'
import {
  countDrafts,
  countDebugRecords,
  countMissingQuestionDate,
  countPolicyDocs,
  countReplies,
  countRepliesToday,
  createPolicyDoc,
  createTemplate,
  deletePolicyDoc,
  deleteTemplate,
  existingPolicyIds,
  getReply,
  getDbCreatedAt,
  getPolicyDoc,
  getPolicyRevision,
  getSettings,
  modePatch,
  getTemplate,
  listActiveTemplates,
  listDebugRecords,
  listPolicyDocs,
  listPolicyRevisions,
  listReplies,
  listTemplates,
  policyUsage,
  saveSettings,
  setPolicyEnabled,
  setTemplateEnabled,
  updatePolicyDoc,
  updateTemplate,
  type PolicyFields,
  type TemplateFields,
} from './store.js'
import {
  ConnectConfigPage,
  ConnectPage,
  DebugRecordCards,
  DebugRecordsPage,
  DebugSummaryPage,
  HomePage,
  LoginPage,
  LogPage,
  LogRow,
  LogRows,
  PoliciesNewPage,
  PoliciesPage,
  PolicyForm,
  PolicyHistory,
  PolicyItem,
  PolicyItems,
  PromptPage,
  ModeBox,
  SettingsBox,
  SettingsEnvPage,
  SettingsModePage,
  SettingsSendPage,
  TemplateForm,
  TemplateItem,
  TemplatesNewPage,
  TemplatesPage,
  WorkflowDocPage,
  WorkflowPage,
} from './views.js'

const COOKIE = 'cs_session'
const WEEK = 7 * 24 * 60 * 60

export type DashboardDeps = {
  authToken: string
  dashboardPassword: string
  getDeps: () => Promise<Deps>
  apiBase: string
  dbKind: string
}

// 목록은 최신순으로 PAGE 건씩 가져온다. 화면 아래에 닿으면 offset 을 올려 이어서 불러온다.
const PAGE = 30
const offsetOf = (c: Context) => Math.max(0, parseInt(c.req.query('offset') ?? '0', 10) || 0)

const dateOrNull = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null)
const intOrNull = (v: unknown) => {
  const n = typeof v === 'string' ? parseInt(v, 10) : NaN
  return Number.isFinite(n) ? n : null
}

function parseTemplateForm(b: Record<string, unknown>): TemplateFields | null {
  const title = String(b.title ?? '').trim()
  const situation = String(b.situation ?? '').trim()
  const body = String(b.body ?? '').trim()
  if (!title || !situation || !body) return null
  const validFrom = dateOrNull(b.validFrom)
  const validUntil = dateOrNull(b.validUntil)
  if (validFrom && validUntil && validFrom > validUntil) return null
  return {
    title,
    situation,
    body,
    challengeId: intOrNull(b.challengeId),
    validFrom,
    validUntil,
    autoSend: b.autoSend === 'on',
    priority: intOrNull(b.priority) ?? 0,
    policyIds: String(b.policyIds ?? '').split(',').map((v) => parseInt(v, 10)).filter((n) => Number.isInteger(n) && n > 0),
  }
}

function parsePolicyForm(b: Record<string, unknown>): PolicyFields | null {
  const title = String(b.title ?? '').trim()
  const body = String(b.body ?? '').trim()
  if (!title || !body) return null
  const sourceUrl = String(b.sourceUrl ?? '').trim()
  return {
    title,
    body,
    summary: String(b.summary ?? '').trim(),
    appliesWhen: String(b.appliesWhen ?? '').trim(),
    tags: String(b.tags ?? '').split(',').map((t) => t.trim()).filter(Boolean),
    owner: String(b.owner ?? '').trim(),
    // javascript: 같은 주소가 링크로 나가지 않게 http(s) 만 받는다
    sourceUrl: /^https?:\/\//.test(sourceUrl) ? sourceUrl : '',
  }
}

export function dashboard(d: DashboardDeps) {
  const app = new Hono()

  app.get('/login', (c) => c.html(<LoginPage />))

  app.post('/login', async (c) => {
    const body = await c.req.parseBody()
    if (!safeEqual(String(body.password ?? ''), d.dashboardPassword)) return c.html(<LoginPage error />, 401)
    const token = await sign({ exp: Math.floor(Date.now() / 1000) + WEEK }, d.authToken)
    setCookie(c, COOKIE, token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: new URL(c.req.url).protocol === 'https:',
      path: '/',
      maxAge: WEEK,
    })
    return c.redirect('/')
  })

  app.post('/logout', (c) => {
    deleteCookie(c, COOKIE, { path: '/' })
    return c.redirect('/login')
  })

  app.use('*', async (c, next) => {
    const token = getCookie(c, COOKIE)
    const ok = token ? await verify(token, d.authToken, 'HS256').then(() => true, () => false) : false
    if (ok) return next()
    if (c.req.header('hx-request')) {
      c.header('HX-Redirect', '/login')
      return c.body(null, 401)
    }
    return c.redirect('/login')
  })

  app.get('/', async (c) => {
    const deps = await d.getDeps()
    const today = todayKst(deps.now())
    const [settings, activeTemplates, drafts, sentToday, debugToday] = await Promise.all([
      getSettings(deps.db),
      listActiveTemplates(deps.db, today),
      countDrafts(deps.db),
      countRepliesToday(deps.db, today, 'sent'),
      countRepliesToday(deps.db, today, 'simulated'),
    ])
    const stats = { activeTemplates: activeTemplates.length, drafts, sentToday, debugToday, maxSendPerDay: settings.maxSendPerDay }
    return c.html(<HomePage stats={stats} settings={settings} />)
  })

  const origin = (c: Context) => new URL(c.req.url).origin

  app.get('/connect', (c) => c.html(<ConnectPage origin={origin(c)} token={d.authToken} />))
  app.get('/connect/config', (c) => c.html(<ConnectConfigPage origin={origin(c)} token={d.authToken} />))
  app.get('/connect/prompt', (c) => c.html(<PromptPage />))

  app.get('/settings', async (c) => {
    const { db } = await d.getDeps()
    return c.html(<SettingsModePage settings={await getSettings(db)} />)
  })
  app.get('/settings/send', async (c) => {
    const { db } = await d.getDeps()
    return c.html(<SettingsSendPage settings={await getSettings(db)} />)
  })
  app.get('/settings/env', async (c) => {
    const { db } = await d.getDeps()
    return c.html(<SettingsEnvPage apiBase={d.apiBase} dbKind={d.dbKind} dbCreatedAt={await getDbCreatedAt(db)} />)
  })

  app.post('/settings/mode', async (c) => {
    const { db } = await d.getDeps()
    const body = await c.req.parseBody()
    const mode = body.value
    if (mode !== 'readOnly' && mode !== 'debug' && mode !== 'live') return c.body(null, 400)
    await saveSettings(db, modePatch(mode))
    return c.html(<ModeBox settings={await getSettings(db)} />)
  })

  // 자동 전송 스위치. test 는 디버깅 모드의 테스트, live 는 운영 모드의 실제 자동 전송이다.
  app.post('/settings/auto', async (c) => {
    const { db } = await d.getDeps()
    const body = await c.req.parseBody()
    const on = body.value === '1'
    if (body.kind === 'test') await saveSettings(db, { debugAutoSendTest: on })
    else if (body.kind === 'live') await saveSettings(db, { autoSendEnabled: on })
    else return c.body(null, 400)
    return c.html(<ModeBox settings={await getSettings(db)} />)
  })

  app.post('/settings', async (c) => {
    const { db } = await d.getDeps()
    const body = await c.req.parseBody()
    const max = Math.min(200, Math.max(1, intOrNull(body.maxSendPerDay) ?? 20))
    await saveSettings(db, {
      maxSendPerDay: max,
      answerFooter: String(body.answerFooter ?? ''),
      questionWindowDays: Math.min(60, Math.max(1, intOrNull(body.questionWindowDays) ?? 3)),
    })
    return c.html(<SettingsBox settings={await getSettings(db)} saved />)
  })

  app.get('/templates', async (c) => {
    const { db, now } = await d.getDeps()
    // 화면은 최근에 만들거나 고친 순이다. (MCP 는 우선순위 순서를 그대로 쓴다)
    const templates = (await listTemplates(db)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id)
    return c.html(<TemplatesPage templates={templates} today={todayKst(now())} />)
  })

  app.post('/templates', async (c) => {
    const { db, now } = await d.getDeps()
    const fields = parseTemplateForm(await c.req.parseBody())
    if (!fields) return c.body(null, 400)
    fields.policyIds = await existingPolicyIds(db, fields.policyIds ?? [])
    const t = await createTemplate(db, fields, now())
    return c.html(<TemplateItem t={t} today={todayKst(now())} />)
  })

  app.get('/templates/new', (c) => c.html(<TemplatesNewPage />))

  app.get('/templates/:id', async (c) => {
    const { db, now } = await d.getDeps()
    const t = await getTemplate(db, Number(c.req.param('id')))
    return t ? c.html(<TemplateItem t={t} today={todayKst(now())} />) : c.body(null, 404)
  })

  app.get('/templates/:id/edit', async (c) => {
    const { db } = await d.getDeps()
    const t = await getTemplate(db, Number(c.req.param('id')))
    return t ? c.html(<TemplateForm t={t} />) : c.body(null, 404)
  })

  app.put('/templates/:id', async (c) => {
    const { db, now } = await d.getDeps()
    const fields = parseTemplateForm(await c.req.parseBody())
    if (!fields) return c.body(null, 400)
    fields.policyIds = await existingPolicyIds(db, fields.policyIds ?? [])
    const t = await updateTemplate(db, Number(c.req.param('id')), fields, now())
    return t ? c.html(<TemplateItem t={t} today={todayKst(now())} />) : c.body(null, 404)
  })

  app.post('/templates/:id/toggle', async (c) => {
    const { db, now } = await d.getDeps()
    const id = Number(c.req.param('id'))
    const current = await getTemplate(db, id)
    if (!current) return c.body(null, 404)
    const t = await setTemplateEnabled(db, id, !current.enabled, now())
    return c.html(<TemplateItem t={t!} today={todayKst(now())} />)
  })

  app.delete('/templates/:id', async (c) => {
    const { db } = await d.getDeps()
    await deleteTemplate(db, Number(c.req.param('id')))
    return c.body('')
  })

  app.get('/policies', async (c) => {
    const { db } = await d.getDeps()
    const offset = offsetOf(c)
    const total = await countPolicyDocs(db, true)
    const policies = await listPolicyDocs(db, true, { limit: PAGE, offset })
    const next = offset + PAGE < total ? `/policies?offset=${offset + PAGE}` : null
    if (offset > 0) return c.html(<PolicyItems policies={policies} next={next} />)
    return c.html(<PoliciesPage policies={policies} total={total} next={next} />)
  })

  app.get('/policies/new', (c) => c.html(<PoliciesNewPage />))

  app.post('/policies', async (c) => {
    const { db, now } = await d.getDeps()
    const fields = parsePolicyForm(await c.req.parseBody())
    if (!fields) return c.body(null, 400)
    return c.html(<PolicyItem p={await createPolicyDoc(db, fields, '사람', now())} />)
  })

  app.get('/policies/:id', async (c) => {
    const { db } = await d.getDeps()
    const p = await getPolicyDoc(db, Number(c.req.param('id')))
    return p ? c.html(<PolicyItem p={p} />) : c.body(null, 404)
  })

  app.get('/policies/:id/edit', async (c) => {
    const { db } = await d.getDeps()
    const p = await getPolicyDoc(db, Number(c.req.param('id')))
    return p ? c.html(<PolicyForm p={p} />) : c.body(null, 404)
  })

  app.put('/policies/:id', async (c) => {
    const { db, now } = await d.getDeps()
    const fields = parsePolicyForm(await c.req.parseBody())
    if (!fields) return c.body(null, 400)
    const p = await updatePolicyDoc(db, Number(c.req.param('id')), fields, '사람', '대시보드에서 수정', now())
    return p ? c.html(<PolicyItem p={p} />) : c.body(null, 404)
  })

  app.post('/policies/:id/toggle', async (c) => {
    const { db, now } = await d.getDeps()
    const id = Number(c.req.param('id'))
    const cur = await getPolicyDoc(db, id)
    if (!cur) return c.body(null, 404)
    return c.html(<PolicyItem p={(await setPolicyEnabled(db, id, !cur.enabled, '사람', now()))!} />)
  })

  app.delete('/policies/:id', async (c) => {
    const { db } = await d.getDeps()
    await deletePolicyDoc(db, Number(c.req.param('id')))
    return c.body('')
  })

  app.get('/policies/:id/history', async (c) => {
    const { db } = await d.getDeps()
    const id = Number(c.req.param('id'))
    const p = await getPolicyDoc(db, id)
    return p ? c.html(<PolicyHistory p={p} revisions={await listPolicyRevisions(db, id)} />) : c.body(null, 404)
  })

  app.post('/policies/:id/restore/:revId', async (c) => {
    const { db, now } = await d.getDeps()
    const id = Number(c.req.param('id'))
    const rev = await getPolicyRevision(db, Number(c.req.param('revId')))
    if (!rev || rev.docId !== id) return c.body(null, 404)
    const p = await updatePolicyDoc(
      db,
      id,
      { title: rev.title, summary: rev.summary, appliesWhen: rev.appliesWhen, tags: rev.tags, body: rev.body },
      '사람',
      `이력 #${rev.id} 로 되돌림`,
      now(),
    )
    return p ? c.html(<PolicyItem p={p} />) : c.body(null, 404)
  })

  app.get('/workflow', async (c) => {
    const { db, now } = await d.getDeps()
    const settings = await getSettings(db)
    const latest = (await listDebugRecords(db, '2000-01-01', 1))[0]
    return c.html(
      <WorkflowPage
        settings={settings}
        lastRecordAt={latest?.updatedAt ?? null}
        todayCount={await countRepliesToday(db, todayKst(now()), 'simulated')}
      />,
    )
  })

  app.get('/workflow/doc', async (c) => {
    const { db } = await d.getDeps()
    return c.html(<WorkflowDocPage settings={await getSettings(db)} />)
  })

  const debugWindow = async (c: Context) => {
    const { db, now } = await d.getDeps()
    const asked = Number(c.req.query('days'))
    const days = [7, 14, 30].includes(asked) ? asked : 14
    const since = sinceKst(now(), days)
    return { db, days, since, records: await listDebugRecords(db, since) }
  }

  app.get('/debug', async (c) => {
    const { db, days, since, records } = await debugWindow(c)
    const policies = policyUsage(records, await listPolicyDocs(db))
    return c.html(<DebugSummaryPage records={records} days={days} since={since} debugMode={(await getSettings(db)).debugMode} policies={policies} />)
  })

  app.get('/debug/records', async (c) => {
    const { db, now } = await d.getDeps()
    const asked = Number(c.req.query('days'))
    const days = [7, 14, 30].includes(asked) ? asked : 14
    const since = sinceKst(now(), days)
    const offset = offsetOf(c)
    const total = await countDebugRecords(db, since)
    const records = await listDebugRecords(db, since, PAGE, offset)
    const policyTitles = Object.fromEntries((await listPolicyDocs(db, true)).map((p) => [p.id, p.title]))
    const next = offset + PAGE < total ? `/debug/records?days=${days}&offset=${offset + PAGE}` : null
    if (offset > 0) return c.html(<DebugRecordCards records={records} policyTitles={policyTitles} next={next} />)
    return c.html(
      <DebugRecordsPage
        records={records}
        total={total}
        next={next}
        days={days}
        since={since}
        policyTitles={policyTitles}
        anyMissingDate={(await countMissingQuestionDate(db)) > 0}
      />,
    )
  })

  const logPage = (path: '/log' | '/log/drafts') => async (c: Context) => {
    const { db } = await d.getDeps()
    const settings = await getSettings(db)
    const status = path === '/log/drafts' ? 'draft' : undefined
    const offset = offsetOf(c)
    const total = await countReplies(db, status)
    const replies = await listReplies(db, PAGE, status, offset)
    const canSend = !settings.readOnly && !settings.debugMode
    const next = offset + PAGE < total ? `${path}?offset=${offset + PAGE}` : null
    if (offset > 0) return c.html(<LogRows replies={replies} canSend={canSend} next={next} />)
    return c.html(
      <LogPage
        replies={replies}
        total={total}
        next={next}
        canSend={canSend}
        path={path}
        anyMissingDate={(await countMissingQuestionDate(db)) > 0}
      />,
    )
  }
  app.get('/log', logPage('/log'))
  app.get('/log/drafts', logPage('/log/drafts'))

  app.post('/replies/backfill-dates', async (c) => {
    const deps = await d.getDeps()
    const { filled, failed } = await backfillQuestionDates(deps)
    return c.html(
      <span>
        접수일을 {filled}건 채웠다{failed > 0 ? `, ${failed}건은 문의를 읽지 못해 비워 뒀다` : ''}. 화면을 새로고침하면 보인다.
      </span>,
    )
  })

  app.post('/replies/:id/send', async (c) => {
    const deps = await d.getDeps()
    const id = Number(c.req.param('id'))
    const result = await sendDraft(deps, id)
    const reply = await getReply(deps.db, id)
    if (!reply) return c.body('')
    const settings = await getSettings(deps.db)
    return c.html(<LogRow r={reply} note={result.ok ? undefined : result.reason} canSend={!settings.readOnly && !settings.debugMode} />)
  })

  app.post('/replies/:id/discard', async (c) => {
    const deps = await d.getDeps()
    const id = Number(c.req.param('id'))
    await discardDraft(deps, id)
    const reply = await getReply(deps.db, id)
    return reply ? c.html(<LogRow r={reply} />) : c.body('')
  })

  return app
}
