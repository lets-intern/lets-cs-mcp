import { describe, expect, it } from 'vitest'
import { saveSettings } from './store.js'
import { question, setup } from './test-helpers.js'

const rpc = (method: string, params: unknown, token?: string) =>
  new Request('http://x/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })

describe('MCP 엔드포인트', () => {
  it('토큰이 없거나 틀리면 401', async () => {
    const { app } = await setup()
    expect((await app.fetch(rpc('tools/list', {}))).status).toBe(401)
    expect((await app.fetch(rpc('tools/list', {}, 'wrong'))).status).toBe(401)
  })

  it('읽기 전용이면 reply_question 도구가 없고, 꺼지면 생긴다', async () => {
    const { app, db } = await setup()
    const names = async () =>
      ((await (await app.fetch(rpc('tools/list', {}, 'secret'))).json()).result.tools as { name: string }[]).map((t) => t.name)

    expect(await names()).toEqual([
      'list_pending_questions',
      'get_question',
      'list_active_templates',
      'list_templates',
      'list_policy_docs',
      'get_policy_doc',
      'search_policy_docs',
      'list_policy_revisions',
      'get_overview',
      'get_debug_summary',
      'list_debug_records',
      'compare_with_human_answers',
      'list_replies',
    ])
    await saveSettings(db, { readOnly: false })
    const all = await names()
    for (const tool of ['reply_question', 'save_template', 'update_template', 'delete_template', 'save_policy_doc', 'update_policy_doc']) expect(all).toContain(tool)
    expect(all).not.toContain('delete_policy_doc') // 정책 삭제는 사람만 한다
  })

  it('문의 목록의 page 는 서버가 1부터 세므로 기본값이 1이고 0 은 거부한다', async () => {
    const { app, listCalls } = await setup()
    const call = async (args: unknown) =>
      (await (await app.fetch(rpc('tools/call', { name: 'list_pending_questions', arguments: args }, 'secret'))).json()).result
    await call({})
    expect(listCalls[0]?.page).toBe(1)
    await call({ page: 2 })
    expect(listCalls[1]?.page).toBe(2)
    const zero = await call({ page: 0 })
    expect(zero.isError).toBe(true)
    expect(listCalls).toHaveLength(2)
  })

  it('MCP 로 템플릿을 만들고 고치고 지운다. 자동 전송은 켤 수 없다', async () => {
    const { app, db } = await setup()
    const { saveSettings, getTemplate } = await import('./store.js')
    const call = async (name: string, args: unknown) => {
      const r = (await (await app.fetch(rpc('tools/call', { name, arguments: args }, 'secret'))).json()).result
      const text = r.content[0].text as string
      // 입력 검사나 없는 도구는 JSON 이 아닌 'MCP error ...' 문장으로 돌아온다
      return { isError: Boolean(r.isError), text, body: /^[[{]/.test(text) ? JSON.parse(text) : null }
    }

    // 읽기 전용일 때는 쓰기 도구가 없어서 호출이 실패한다
    const blocked = await call('save_template', { title: 'a', situation: 'b', body: 'c' })
    expect(blocked.isError).toBe(true)
    expect(blocked.text).toContain('not found')

    await saveSettings(db, { readOnly: false })
    const created = await call('save_template', {
      title: '환불', situation: '환불 문의', body: '가이드', validUntil: '2026-12-31', autoSend: true,
    })
    expect(created.isError).toBe(false)
    const id = created.body.template.id
    expect(created.body.template).toMatchObject({ title: '환불', autoSend: false, status: 'active', validUntil: '2026-12-31' })
    expect((await getTemplate(db, id))?.autoSend).toBe(false)

    const updated = await call('update_template', { id, body: '고친 가이드', validUntil: null, challengeId: 10 })
    expect(updated.body.template).toMatchObject({ body: '고친 가이드', validUntil: null, challengeId: 10, autoSend: false })

    expect((await call('update_template', { id, validFrom: '2026-12-05', validUntil: '2026-12-01' })).isError).toBe(true)
    expect((await call('update_template', { id: 9999, title: 'x' })).isError).toBe(true)
    expect((await call('save_template', { title: 'a', situation: 'b', body: 'c', validFrom: '12/05' })).isError).toBe(true)

    const off = await call('update_template', { id, enabled: false })
    expect(off.body.template.status).toBe('disabled')
    const all = await call('list_templates', {})
    expect(all.body).toHaveLength(1)
    const active = await call('list_active_templates', {})
    expect(active.body.templates).toHaveLength(0)

    expect((await call('delete_template', { id })).isError).toBe(false)
    expect((await call('list_templates', {})).body).toHaveLength(0)
  })

  it('AI 가 현황, 디버깅 경과, 기록을 스스로 읽을 수 있다. 모드는 읽기만 된다', async () => {
    const { app, db, deps } = await setup([question({ id: 1 }), question({ id: 2, userName: '김철수' })])
    const { saveSettings, createTemplate } = await import('./store.js')
    const { submitReply } = await import('./reply.js')
    const call = async (name: string, args: unknown) =>
      JSON.parse((await (await app.fetch(rpc('tools/call', { name, arguments: args }, 'secret'))).json()).result.content[0].text)

    await saveSettings(db, { readOnly: false })
    const t = await createTemplate(
      db,
      { title: '환불', situation: 's', body: '가이드', challengeId: null, validFrom: null, validUntil: null, autoSend: true, priority: 0 },
      new Date('2026-11-27T01:00:00Z'),
    )
    await submitReply(deps, { challengeId: 10, questionId: 1, body: '첫 답변', templateId: t.id, mode: 'send' })
    await submitReply(deps, { challengeId: 10, questionId: 2, body: '둘째 답변', mode: 'draft' })

    const overview = await call('get_overview', {})
    expect(overview).toMatchObject({ modes: { readOnly: false, debugMode: true, autoSendEnabled: false }, activeTemplates: 1, debugRecordsToday: 2 })

    const summary = await call('get_debug_summary', { days: 7 })
    expect(summary.total).toBe(2)
    expect(summary.byIntended).toEqual({ wouldAutoSend: 1, wouldBeDraft: 1 })
    expect(summary.byTemplate).toEqual(expect.arrayContaining([{ template: `#${t.id} 환불`, count: 1 }, { template: '템플릿 없이 작성', count: 1 }]))

    const records = await call('list_debug_records', {})
    expect(records.total).toBe(2)
    expect(records.records[0]).toMatchObject({ questionContent: '환불하고 싶어요', answer: expect.any(String), intended: expect.any(String) })
    const only = await call('list_debug_records', { templateId: t.id })
    expect(only.total).toBe(1)
    expect(only.records[0]).toMatchObject({ templateTitle: '환불', answer: '첫 답변', intended: 'send' })
    expect(JSON.stringify(records)).not.toContain('secret@x.com')
  })

  it('문의를 읽을 때 이메일과 전화번호는 내보내지 않는다', async () => {
    const { app } = await setup()
    const res = await app.fetch(rpc('tools/call', { name: 'list_pending_questions', arguments: {} }, 'secret'))
    const text = (await res.json()).result.content[0].text as string
    expect(text).toContain('홍길동')
    expect(text).not.toContain('secret@x.com')
    expect(text).not.toContain('010-0000-0000')
  })
})

async function login(app: Awaited<ReturnType<typeof setup>>['app']) {
  const res = await app.request('/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'password=pw',
  })
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!
}

const form = (cookie: string, body: string, method = 'POST') => ({
  method,
  headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
  body,
})

describe('대시보드', () => {
  it('로그인 전에는 로그인 화면으로 보내고, 틀린 비밀번호는 거부한다', async () => {
    const { app } = await setup()
    const res = await app.request('/')
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/login')
    const bad = await app.request('/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'password=nope',
    })
    expect(bad.status).toBe(401)
  })

  it('상단에는 섹션, 왼쪽에는 그 섹션의 하위 메뉴가 놓인다', async () => {
    const { app } = await setup()
    const cookie = await login(app)
    const get = async (path: string) => {
      const res = await app.request(`http://dash.test${path}`, { headers: { cookie } })
      expect(res.status, path).toBe(200)
      return res.text()
    }

    const home = await get('/')
    for (const label of ['대시보드', '연결', '설정', '템플릿', '정책', '디버깅', '기록']) expect(home).toContain(`>${label}</a>`)
    expect(home).not.toContain('class="side"') // 하위 메뉴가 하나뿐인 섹션은 왼쪽 메뉴를 그리지 않는다
    expect(home).not.toContain('data-copy="secret"') // 첫 페이지에 키를 두지 않는다

    const connect = await get('/connect')
    expect(connect).toContain('class="side"')
    for (const label of ['서버 주소와 키', 'Claude 설정', '예약 실행 프롬프트']) expect(connect).toContain(`>${label}</a>`)
    expect(connect).toContain('http://dash.test/mcp')
    expect(connect).toContain('data-copy="secret"')

    const config = await get('/connect/config')
    expect(config).toContain('claude mcp add --transport http lets-cs http://dash.test/mcp')
    expect(await get('/connect/prompt')).toContain('lets-cs MCP 로 챌린지 문의를 처리한다')

    const mode = await get('/settings')
    for (const name of ['읽기 전용', '디버깅', '운영', '자동 전송']) expect(mode).toContain(name)
    expect(mode).toContain('운영 모드로 전환')
    expect(await get('/settings/send')).toContain('하루 자동 전송 상한')
    expect(await get('/settings/env')).toContain('http://lets.test')

    const templates = await get('/templates')
    expect(templates).toContain('>새 템플릿</a>')
    expect(await get('/templates/new')).toContain('새 템플릿 (답변 가이드)')
    for (const path of ['/policies', '/policies/new', '/debug', '/debug/records', '/log', '/log/drafts']) await get(path)

    // 워크플로우는 섹션들 오른쪽에 있고, 로그아웃이 맨 오른쪽 끝이다
    const nav = home.slice(home.indexOf('<nav>'), home.indexOf('</nav>'))
    expect(nav.indexOf('기록')).toBeGreaterThan(-1)
    expect(nav.indexOf('워크플로우')).toBeGreaterThan(nav.indexOf('기록'))
    expect(nav.indexOf('로그아웃')).toBeGreaterThan(nav.indexOf('워크플로우'))
    const flow = await get('/workflow')
    expect(flow).toContain('매일 자정 자동 처리 흐름')
    expect(flow).toContain('00:00')
    expect(flow).not.toContain('12:00')
    for (const step of ['현황과 모드 확인', '지난 결과 점검', '스스로 개선', '미답변 문의 읽기', '답변 작성', '기록 또는 전송', '보고']) expect(flow).toContain(step)
    expect(flow).toContain('class="conn"')
    expect(await get('/workflow/doc')).toContain('모드별 동작')
    expect(await get('/policies')).toContain('>새 정책</a>')
  })

  it('동작 모드 버튼이 읽기 전용, 디버깅, 운영을 오간다', async () => {
    const { app, db } = await setup()
    const { getSettings, modeOf } = await import('./store.js')
    const cookie = await login(app)
    expect(modeOf(await getSettings(db))).toBe('readOnly') // 처음에는 읽기 전용
    const debug = await app.request('/settings/mode', form(cookie, 'value=debug'))
    expect(await debug.text()).toContain('운영 모드로 전환')
    expect(await getSettings(db)).toMatchObject({ readOnly: false, debugMode: true })
    await app.request('/settings/mode', form(cookie, 'value=live'))
    expect(await getSettings(db)).toMatchObject({ readOnly: false, debugMode: false })
    // 읽기 전용으로 돌리면 디버깅도 함께 켜져, 다시 풀어도 곧바로 운영이 되지 않는다
    await app.request('/settings/mode', form(cookie, 'value=readOnly'))
    expect(await getSettings(db)).toMatchObject({ readOnly: true, debugMode: true })
    expect((await app.request('/settings/mode', form(cookie, 'value=nope'))).status).toBe(400)
  })

  it('자동 전송 스위치는 디버깅 테스트와 운영 실제 전송이 따로다', async () => {
    const { app, db } = await setup()
    const { getSettings } = await import('./store.js')
    const cookie = await login(app)
    expect(await getSettings(db)).toMatchObject({ debugAutoSendTest: true, autoSendEnabled: false })
    await app.request('/settings/auto', form(cookie, 'kind=test&value=0'))
    expect(await getSettings(db)).toMatchObject({ debugAutoSendTest: false, autoSendEnabled: false })
    await app.request('/settings/auto', form(cookie, 'kind=live&value=1'))
    expect(await getSettings(db)).toMatchObject({ debugAutoSendTest: false, autoSendEnabled: true })
    expect((await app.request('/settings/auto', form(cookie, 'kind=x&value=1'))).status).toBe(400)
  })

  it('템플릿을 만들고 끄고 지운다', async () => {
    const { app } = await setup()
    const cookie = await login(app)
    const created = await app.request(
      '/templates',
      form(cookie, 'title=환불&situation=환불 문의&body=안내&validUntil=2026-12-31&autoSend=on'),
    )
    const html = await created.text()
    expect(html).toContain('환불')
    expect(html).toContain('자동 전송')
    expect(html).toContain('~ 2026-12-31')

    const bad = await app.request('/templates', form(cookie, 'title=&situation=a&body=b'))
    expect(bad.status).toBe(400)
    const reversed = await app.request('/templates', form(cookie, 'title=a&situation=a&body=b&validFrom=2026-12-02&validUntil=2026-12-01'))
    expect(reversed.status).toBe(400)

    const toggled = await app.request('/templates/1/toggle', form(cookie, ''))
    expect(await toggled.text()).toContain('켜기')
    const del = await app.request('/templates/1', form(cookie, '', 'DELETE'))
    expect(del.status).toBe(200)
  })

  it('디버깅 경과에 문의, 템플릿, 쓴 답변, 운영이었다면의 결과가 쌓여 보인다', async () => {
    const { app, deps, saved } = await setup()
    const { submitReply } = await import('./reply.js')
    const { createTemplate } = await import('./store.js')
    const cookie = await login(app)

    const empty = await (await app.request('/debug', { headers: { cookie } })).text()
    expect(empty).toContain('디버깅 기록이 없다')

    await saveSettings(deps.db, { readOnly: false })
    const t = await createTemplate(
      deps.db,
      { title: '환불 안내', situation: 's', body: '가이드', challengeId: null, validFrom: null, validUntil: null, autoSend: true, priority: 0 },
      new Date(),
    )
    await submitReply(deps, { challengeId: 10, questionId: 1, body: '부분 환불만 가능합니다', templateId: t.id, mode: 'send' })

    const summary = await (await app.request('/debug', { headers: { cookie } })).text()
    expect(summary).toContain('<strong>1</strong>건') // 기록 1건
    expect(summary).toContain('운영이었다면 자동 전송')
    expect(summary).toContain('환불 안내')
    expect(summary).toContain('class="split"')
    expect(summary).toContain('class="bar"')
    expect(summary).not.toContain('자동 전송 후보가 하나도 없다') // 자동 전송 1건이 있으므로 안내가 없다
    expect(summary).toContain('유저에게는 아무것도 보내지 않았다')

    const records = await (await app.request('/debug/records', { headers: { cookie } })).text()
    expect(records).toContain('환불하고 싶어요')
    expect(records).toContain('템플릿: 환불 안내')
    expect(records).toContain('부분 환불만 가능합니다')
    expect(saved).toHaveLength(0)

    expect((await app.request('/debug?days=7', { headers: { cookie } })).status).toBe(200)
  })

  it('기록 화면에서 남아 있는 초안을 어드민에 저장할 수 있다', async () => {
    const { app, deps, saved } = await setup()
    const { insertReply } = await import('./store.js')
    await saveSettings(deps.db, { readOnly: false, debugMode: false })
    await insertReply(
      deps.db,
      { questionId: 1, challengeId: 10, templateId: null, status: 'draft', body: '안내', error: null, userName: null, questionTitle: null, note: null,
        questionContent: null, questionCreatedAt: null, challengeTitle: null, templateTitle: null, intended: 'draft', policyIds: [] },
      new Date('2026-11-27T01:00:00Z'),
    )
    const cookie = await login(app)
    const log = await (await app.request('/log', { headers: { cookie } })).text()
    expect(log).toContain('초안')
    expect(log).toContain('>어드민에 저장<')

    await saveSettings(deps.db, { debugMode: true })
    const blocked = await (await app.request('/log', { headers: { cookie } })).text()
    expect(blocked).not.toContain('>어드민에 저장<')
    const refused = await app.request('/replies/1/send', form(cookie, ''))
    expect(await refused.text()).toContain('디버깅 모드라 유저에게 보낼 수 없다')
    expect(saved).toHaveLength(0)

    await saveSettings(deps.db, { debugMode: false })
    const sent = await app.request('/replies/1/send', form(cookie, ''))
    expect(await sent.text()).toContain('어드민 저장(비노출)')
    expect(saved).toHaveLength(1)
  })
})

describe('정책 문서', () => {
  const policy = (over: Record<string, unknown> = {}) => ({
    title: '페이백 정책',
    summary: '페이백 지급 조건',
    appliesWhen: '페이백, 환급을 묻는 문의',
    tags: ['페이백', '환급'],
    owner: '호정',
    sourceUrl: 'https://notion.so/policy-1',
    body: '페이백은 챌린지 종료 후 2주 뒤에 지급한다. 단 미션 80% 이상 제출한 경우에 한한다.',
    ...over,
  })

  it('저장소: 만들고 고치면 이전 내용이 이력에 남고, 검색은 제목, 태그, 본문을 점수로 찾는다', async () => {
    const { db } = await setup()
    const { createPolicyDoc, updatePolicyDoc, listPolicyRevisions, searchPolicyDocs, getPolicyDoc, existingPolicyIds } = await import('./store.js')
    const now = new Date('2026-11-27T01:00:00Z')
    const a = await createPolicyDoc(db, { ...policy(), tags: ['페이백'] }, '사람', now)
    const b = await createPolicyDoc(db, policy({ title: '환불 정책', summary: '환불 가능 범위', appliesWhen: '환불 문의', tags: ['환불'], body: '결제 후 7일 이내 부분 환불이 가능하다.' }), '사람', now)
    expect(a).toMatchObject({ lastEditor: '사람', owner: '호정', tags: ['페이백'] })

    const hits = await searchPolicyDocs(db, '페이백 지급')
    expect(hits[0]).toMatchObject({ id: a.id, title: '페이백 정책' })
    expect(hits[0]!.snippet).toContain('지급')
    expect(hits.map((h) => h.id)).not.toContain(b.id)
    expect(await searchPolicyDocs(db, '없는단어')).toEqual([])
    expect((await searchPolicyDocs(db, '환불'))[0]?.id).toBe(b.id)

    const updated = await updatePolicyDoc(db, a.id, { summary: '정리한 요약', body: '새 본문' }, 'AI', '요약 정리', now)
    expect(updated).toMatchObject({ summary: '정리한 요약', body: '새 본문', lastEditor: 'AI', owner: '호정', sourceUrl: 'https://notion.so/policy-1' })
    expect(updated!.contentHash).not.toBe(a.contentHash)
    const revisions = await listPolicyRevisions(db, a.id)
    expect(revisions).toHaveLength(1)
    expect(revisions[0]).toMatchObject({ summary: '페이백 지급 조건', replacedBy: 'AI', editNote: '요약 정리' })
    expect(revisions[0]!.body).toContain('2주 뒤')
    expect((await getPolicyDoc(db, a.id))?.title).toBe('페이백 정책')
    expect(await existingPolicyIds(db, [a.id, 999, a.id])).toEqual([a.id])
  })

  it('MCP: AI 가 읽고 검색하고 정리한다. 담당자와 원문은 못 바꾸고 삭제 도구는 없다', async () => {
    const { app, db } = await setup()
    const { saveSettings, createPolicyDoc } = await import('./store.js')
    const call = async (name: string, args: unknown) => {
      const r = (await (await app.fetch(rpc('tools/call', { name, arguments: args }, 'secret'))).json()).result
      const text = r.content[0].text as string
      return { isError: Boolean(r.isError), text, body: /^[[{]/.test(text) ? JSON.parse(text) : null }
    }
    const doc = await createPolicyDoc(db, policy(), '사람', new Date())

    // 읽기 전용이어도 읽기는 된다
    const list = await call('list_policy_docs', {})
    expect(list.body[0]).toMatchObject({ id: doc.id, title: '페이백 정책', owner: '호정', bodyChars: expect.any(Number) })
    expect(list.body[0].body).toBeUndefined() // 목차에는 본문이 없다
    expect((await call('get_policy_doc', { id: doc.id })).body.body).toContain('2주 뒤')
    expect((await call('search_policy_docs', { query: '환급' })).body[0].id).toBe(doc.id)
    expect((await call('update_policy_doc', { id: doc.id, editNote: 'x', summary: 'y' })).text).toContain('not found') // 쓰기 도구는 숨겨져 있다

    await saveSettings(db, { readOnly: false })
    expect((await call('update_policy_doc', { id: doc.id, summary: '요약만' })).isError).toBe(true) // editNote 필수

    const edited = await call('update_policy_doc', { id: doc.id, editNote: '요약을 한 줄로 정리', summary: '지급 조건 요약', tags: ['페이백', '지급'] })
    expect(edited.isError).toBe(false)
    expect(edited.body.policy).toMatchObject({ summary: '지급 조건 요약', tags: ['페이백', '지급'], lastEditor: 'AI', owner: '호정', sourceUrl: 'https://notion.so/policy-1' })

    const revisions = await call('list_policy_revisions', { id: doc.id })
    expect(revisions.body).toHaveLength(1)
    expect(revisions.body[0]).toMatchObject({ replacedBy: 'AI', editNote: '요약을 한 줄로 정리', summary: '페이백 지급 조건' })

    const created = await call('save_policy_doc', { title: '정리본', body: '내용', tags: ['a'] })
    expect(created.body.policy).toMatchObject({ owner: 'AI 정리', sourceUrl: '', lastEditor: 'AI' })

    const off = await call('update_policy_doc', { id: doc.id, editNote: '안 쓰는 문서', enabled: false })
    expect(off.body.policy.enabled).toBe(false)
    expect((await call('list_policy_docs', {})).body.map((p: { id: number }) => p.id)).not.toContain(doc.id)
    expect((await call('list_policy_docs', { includeDisabled: true })).body.map((p: { id: number }) => p.id)).toContain(doc.id)
    expect((await call('delete_policy_doc', { id: doc.id })).isError).toBe(true)
  })

  it('답변에 근거 정책을 남기고, 디버깅 요약이 쓰인 정책과 안 쓰인 정책을 보여준다', async () => {
    const { app, db, deps } = await setup([question({ id: 1 }), question({ id: 2 })])
    const { saveSettings, createPolicyDoc } = await import('./store.js')
    const { submitReply } = await import('./reply.js')
    const call = async (name: string, args: unknown) =>
      JSON.parse((await (await app.fetch(rpc('tools/call', { name, arguments: args }, 'secret'))).json()).result.content[0].text)
    await saveSettings(db, { readOnly: false })
    const used = await createPolicyDoc(db, policy(), '사람', new Date())
    const unused = await createPolicyDoc(db, policy({ title: '안 쓰는 정책' }), '사람', new Date())

    await submitReply(deps, { challengeId: 10, questionId: 1, body: '답변', mode: 'draft', policyIds: [used.id, 999] })
    await submitReply(deps, { challengeId: 10, questionId: 2, body: '답변', mode: 'draft' })

    const records = await call('list_debug_records', {})
    const byQ = Object.fromEntries(records.records.map((r: { questionId: number; policyIds: number[] }) => [r.questionId, r.policyIds]))
    expect(byQ[1]).toEqual([used.id]) // 없는 번호 999 는 버려진다
    expect(byQ[2]).toEqual([])

    const summary = await call('get_debug_summary', {})
    expect(summary.policies.used).toEqual([{ id: used.id, title: '페이백 정책', count: 1 }])
    expect(summary.policies.unused).toEqual([{ id: unused.id, title: '안 쓰는 정책' }])
    expect(summary.policies.recordsWithoutPolicy).toBe(1)
    expect((await call('get_overview', {})).policyDocs).toBe(2)
  })

  it('MCP 로 템플릿에 근거 정책을 연결한다', async () => {
    const { app, db } = await setup()
    const { saveSettings, createPolicyDoc } = await import('./store.js')
    const call = async (name: string, args: unknown) =>
      JSON.parse((await (await app.fetch(rpc('tools/call', { name, arguments: args }, 'secret'))).json()).result.content[0].text)
    await saveSettings(db, { readOnly: false })
    const doc = await createPolicyDoc(db, policy(), '사람', new Date())
    const t = await call('save_template', { title: '페이백', situation: 's', body: 'b', policyIds: [doc.id, 999] })
    expect(t.template.policyIds).toEqual([doc.id])
    const u = await call('update_template', { id: t.template.id, body: '고침' })
    expect(u.template.policyIds).toEqual([doc.id]) // 안 주면 그대로
    expect((await call('update_template', { id: t.template.id, policyIds: [] })).template.policyIds).toEqual([])
  })

  it('대시보드: 정책을 만들고 고치고 이력에서 되돌리고 끄고 지운다', async () => {
    const { app, db } = await setup()
    const { listPolicyDocs, listPolicyRevisions, getPolicyDoc } = await import('./store.js')
    const cookie = await login(app)

    const created = await (await app.request('/policies', form(cookie, 'title=페이백 정책&body=원래 본문&owner=호정&tags=페이백, 환급&sourceUrl=https://notion.so/p1&summary=요약'))).text()
    expect(created).toContain('페이백 정책')
    expect(created).toContain('담당 호정')
    expect(created).toContain('href="https://notion.so/p1"')
    const [doc] = await listPolicyDocs(db, true)

    // 위험한 주소는 링크가 되지 않는다. 제목과 본문이 없으면 거부한다
    const risky = await (await app.request('/policies', form(cookie, 'title=위험&body=내용&sourceUrl=javascript:alert(1)'))).text()
    expect(risky).not.toContain('href="javascript')
    expect((await app.request('/policies', form(cookie, 'title=&body=x'))).status).toBe(400)

    const edited = await (await app.request(`/policies/${doc!.id}`, form(cookie, 'title=페이백 정책&body=고친 본문&owner=호정', 'PUT'))).text()
    expect(edited).toContain('마지막 수정 사람')
    const revisions = await listPolicyRevisions(db, doc!.id)
    expect(revisions).toHaveLength(1)

    const history = await (await app.request(`/policies/${doc!.id}/history`, { headers: { cookie } })).text()
    expect(history).toContain('대시보드에서 수정')
    expect(history).toContain('이 내용으로 되돌리기')

    const restored = await (await app.request(`/policies/${doc!.id}/restore/${revisions[0]!.id}`, form(cookie, ''))).text()
    expect(restored).toContain('본문 보기')
    expect((await getPolicyDoc(db, doc!.id))?.body).toBe('원래 본문')
    expect(await listPolicyRevisions(db, doc!.id)).toHaveLength(2) // 되돌리기도 이력에 남는다
    expect((await app.request(`/policies/${doc!.id}/restore/9999`, form(cookie, ''))).status).toBe(404)

    expect(await (await app.request(`/policies/${doc!.id}/toggle`, form(cookie, ''))).text()).toContain('꺼짐')
    expect((await app.request(`/policies/${doc!.id}`, form(cookie, '', 'DELETE'))).status).toBe(200)
    expect((await listPolicyDocs(db, true)).map((p) => p.id)).not.toContain(doc!.id)
    expect(await listPolicyRevisions(db, doc!.id)).toHaveLength(0)
  })

  it('대시보드: 템플릿 폼의 근거 정책 번호는 존재하는 것만 저장되고 디버깅 화면에 근거 정책이 보인다', async () => {
    const { app, db, deps } = await setup()
    const { createPolicyDoc, saveSettings, listTemplates } = await import('./store.js')
    const { submitReply } = await import('./reply.js')
    const cookie = await login(app)
    const doc = await createPolicyDoc(db, policy(), '사람', new Date())

    const html = await (await app.request('/templates', form(cookie, `title=t&situation=s&body=b&policyIds=${doc.id}, 777`))).text()
    expect(html).toContain(`정책 #${doc.id}`)
    expect((await listTemplates(db))[0]?.policyIds).toEqual([doc.id])

    await saveSettings(db, { readOnly: false })
    await submitReply(deps, { challengeId: 10, questionId: 1, body: '답변', mode: 'draft', policyIds: [doc.id] })
    const records = await (await app.request('/debug/records', { headers: { cookie } })).text()
    expect(records).toContain(`근거 정책 #${doc.id} 페이백 정책`)
    const summary = await (await app.request('/debug', { headers: { cookie } })).text()
    expect(summary).toContain('정책 문서는 얼마나 쓰였나')
  })
})

describe('기록의 문의 접수일', () => {
  it('기록 화면과 디버깅 기록에 문의 접수일, 기록 시각, 며칠 뒤 기록했는지가 보인다', async () => {
    const { app, deps } = await setup([question({ id: 1, createDate: '2026-11-26T09:00:00' }), question({ id: 2, createDate: '2026-11-27T08:00:00' })])
    const { submitReply } = await import('./reply.js')
    await saveSettings(deps.db, { readOnly: false })
    await submitReply(deps, { challengeId: 10, questionId: 1, body: '답변1', mode: 'draft' })
    await submitReply(deps, { challengeId: 10, questionId: 2, body: '답변2', mode: 'draft' })
    const cookie = await login(app)

    const records = await (await app.request('/debug/records', { headers: { cookie } })).text()
    expect(records).toContain('문의 접수 2026-11-26 09:00:00')
    expect(records).toContain('기록 2026-11-27 10:00:00')
    expect(records).toContain('접수 1일 뒤 기록')
    expect(records).toContain('접수한 날 기록')
    expect(records).not.toContain('문의 접수일 채우기') // 접수일이 다 있으면 버튼이 없다

    // 기록 화면(운영 모드에서 만든 초안)에도 같은 정보가 열로 보인다
    await saveSettings(deps.db, { debugMode: false })
    await submitReply(deps, { challengeId: 10, questionId: 1, body: '초안', mode: 'draft' })
    const log = await (await app.request('/log', { headers: { cookie } })).text()
    expect(log).toContain('<th>문의 접수</th>')
    expect(log).toContain('<th>기록 시각</th>')
    expect(log).toContain('2026-11-26 09:00:00')
  })

  it('접수일이 없는 기록은 표시하고 채우기 버튼으로 채운다. MCP 기록에도 두 시각이 있다', async () => {
    const { app, db, deps } = await setup([question({ id: 7, createDate: '2026-11-24T10:00:00' })])
    const { insertReply } = await import('./store.js')
    await insertReply(
      db,
      { questionId: 7, challengeId: 10, templateId: null, status: 'simulated', body: '옛 기록', error: null, userName: '홍길동', questionTitle: '제목', note: null,
        questionContent: '내용', questionCreatedAt: null, challengeTitle: '챌린지', templateTitle: null, intended: 'draft', policyIds: [] },
      new Date('2026-11-27T01:00:00Z'),
    )
    const cookie = await login(app)
    const before = await (await app.request('/debug/records', { headers: { cookie } })).text()
    expect(before).toContain('문의 접수 저장 전 기록')
    expect(before).toContain('문의 접수일 채우기')

    const filled = await (await app.request('/replies/backfill-dates', form(cookie, ''))).text()
    expect(filled).toContain('접수일을 1건 채웠다')
    const after = await (await app.request('/debug/records', { headers: { cookie } })).text()
    expect(after).toContain('문의 접수 2026-11-24 10:00:00')
    expect(after).toContain('접수 3일 뒤 기록')

    const rec = JSON.parse((await (await app.fetch(rpc('tools/call', { name: 'list_debug_records', arguments: {} }, 'secret'))).json()).result.content[0].text)
    expect(rec.records[0]).toMatchObject({ questionCreatedAt: '2026-11-24 10:00:00', recordedAt: '2026-11-27 10:00:00' })
    void deps
  })
})

describe('목록은 최신순이고 스크롤하면 이어서 불러온다', () => {
  const minute = (i: number) => new Date(Date.UTC(2026, 10, 27, 0, i)) // KST 2026-11-27 09:00 + i 분
  const num = (i: number) => String(i).padStart(2, '0')

  it('기록: 최근에 만들거나 고친 것이 위에 오고, 30건씩 끊어 다음 조각을 불러온다', async () => {
    const { app, db } = await setup()
    const { insertReply, updateReply } = await import('./store.js')
    const base = { challengeId: 10, templateId: null, status: 'draft' as const, error: null, userName: null, questionTitle: null, note: null,
      questionContent: null, questionCreatedAt: null, challengeTitle: null, templateTitle: null, intended: 'draft' as const, policyIds: [] as number[] }
    const ids: number[] = []
    for (let i = 1; i <= 35; i++) ids.push((await insertReply(db, { ...base, questionId: i, body: `R-${num(i)}` }, minute(i))).id)
    await updateReply(db, ids[0]!, { status: 'draft', body: 'R-01' }, minute(60)) // 가장 오래된 기록을 가장 나중에 고침
    const cookie = await login(app)

    const first = await (await app.request('/log', { headers: { cookie } })).text()
    expect(first).toContain('최신순. 총 35건 중 30건')
    const at = (t: string) => first.indexOf(`>${t}<`)
    expect(at('R-01')).toBeGreaterThan(-1) // 방금 고친 것이 맨 위
    expect(at('R-01')).toBeLessThan(at('R-35'))
    expect(at('R-35')).toBeLessThan(at('R-34'))
    expect(at('R-34')).toBeLessThan(at('R-07'))
    expect(first).not.toContain('>R-06<') // 30건 밖
    expect(first).toContain('hx-get="/log?offset=30"')
    expect(first).toContain('hx-trigger="revealed"')

    const more = await (await app.request('/log?offset=30', { headers: { cookie } })).text()
    expect(more).not.toContain('<html')
    for (const t of ['R-06', 'R-05', 'R-02']) expect(more).toContain(`>${t}<`)
    expect(more.indexOf('>R-06<')).toBeLessThan(more.indexOf('>R-02<'))
    expect(more).not.toContain('hx-trigger="revealed"') // 마지막 조각이라 더 없다
  })

  it('정책 문서와 디버깅 기록과 템플릿도 최신순이다', async () => {
    const { app, db } = await setup()
    const { createPolicyDoc, createTemplate, insertReply, updatePolicyDoc } = await import('./store.js')
    const fields = (n: number) => ({ title: `정책-${num(n)}`, summary: '', appliesWhen: '', tags: [], owner: '', sourceUrl: '', body: `본문${n}` })
    const policyIds: number[] = []
    for (let i = 1; i <= 35; i++) policyIds.push((await createPolicyDoc(db, fields(i), '사람', minute(i))).id)
    await updatePolicyDoc(db, policyIds[0]!, { summary: '고침' }, '사람', 'x', minute(60)) // 가장 오래된 문서를 가장 나중에 고침

    const base = { challengeId: 10, templateId: null, status: 'simulated' as const, error: null, userName: null, questionTitle: null, note: null,
      questionContent: null, questionCreatedAt: null, challengeTitle: null, templateTitle: null, intended: 'draft' as const, policyIds: [] as number[] }
    for (let i = 1; i <= 35; i++) await insertReply(db, { ...base, questionId: i, body: `D-${num(i)}` }, minute(i))

    const tf = { situation: 's', body: 'b', challengeId: null, validFrom: null, validUntil: null, autoSend: false, priority: 0 }
    await createTemplate(db, { ...tf, title: '오래된 템플릿', priority: 99 }, minute(1))
    await createTemplate(db, { ...tf, title: '새 템플릿' }, minute(2))

    const cookie = await login(app)
    const get = async (path: string) => (await app.request(path, { headers: { cookie } })).text()

    const policies = await get('/policies')
    expect(policies.indexOf('정책-01')).toBeLessThan(policies.indexOf('정책-35')) // 방금 고친 것이 맨 위
    expect(policies.indexOf('정책-35')).toBeLessThan(policies.indexOf('정책-34'))
    expect(policies).not.toContain('정책-05')
    expect(policies).toContain('hx-get="/policies?offset=30"')
    const policiesMore = await get('/policies?offset=30')
    expect(policiesMore).toContain('정책-05')
    expect(policiesMore).not.toContain('hx-trigger="revealed"')

    const records = await get('/debug/records')
    expect(records.indexOf('D-35')).toBeLessThan(records.indexOf('D-34'))
    expect(records).not.toContain('D-05')
    expect(records).toContain('hx-get="/debug/records?days=14&amp;offset=30"')
    expect(await get('/debug/records?days=14&offset=30')).toContain('D-05')

    const templates = await get('/templates')
    expect(templates.indexOf('새 템플릿')).toBeLessThan(templates.indexOf('오래된 템플릿')) // 우선순위가 높아도 화면은 최신순
  })
})

describe('AI 답변 대상 기간', () => {
  const lexical = (text: string) =>
    JSON.stringify({ root: { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', text }] }, { type: 'paragraph', children: [{ type: 'text', text: '두 번째 줄' }] }] } })
  const call = async (app: { fetch: (r: Request) => Promise<Response> | Response }, name: string, args: unknown) => {
    const r = (await (await app.fetch(rpc('tools/call', { name, arguments: args }, 'secret'))).json()).result
    const text = r.content[0].text as string
    return { isError: Boolean(r.isError), text, body: /^[[{]/.test(text) ? JSON.parse(text) : null }
  }

  it('미답변 목록은 기간(기본 3일) 안의 문의만 주고, 오래된 문의를 만나면 끝났다고 알린다', async () => {
    const { app, db } = await setup([
      question({ id: 3, createDate: '2026-11-27T01:00:00' }),
      question({ id: 2, createDate: '2026-11-25T10:00:00' }), // 3일째(오늘 포함)라 대상
      question({ id: 1, createDate: '2026-11-24T23:59:59' }), // 기간 밖
    ])
    const { getSettings } = await import('./store.js')
    expect((await getSettings(db)).questionWindowDays).toBe(3)

    const r = await call(app, 'list_pending_questions', {})
    expect(r.body.questionList.map((q: { id: number }) => q.id)).toEqual([3, 2])
    expect(r.body.windowEnded).toBe(true)
    expect(r.body.window).toEqual({ days: 3, since: '2026-11-25' })

    const done = await call(app, 'list_pending_questions', { answerStatus: 'COMPLETED' })
    expect(done.body.window).toBeUndefined() // 완료 문의는 학습용이라 기간 제한이 없다
  })

  it('기간 밖 문의에는 답변 기록도 거부하고, 기간을 넓히면 허용한다', async () => {
    const { app, db } = await setup([question({ id: 1, createDate: '2026-11-20T10:00:00' })])
    const { saveSettings } = await import('./store.js')
    await saveSettings(db, { readOnly: false })
    const body = { challengeId: 10, questionId: 1, body: '답변', mode: 'draft' }
    const refused = await call(app, 'reply_question', body)
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('대상 기간(최근 3일) 밖')

    await saveSettings(db, { questionWindowDays: 10 })
    expect((await call(app, 'reply_question', body)).isError).toBe(false)
  })

  it('대시보드 전송 설정에서 기간을 바꾼다(1~60일로 제한)', async () => {
    const { app, db } = await setup()
    const { getSettings } = await import('./store.js')
    const cookie = await login(app)
    expect(await (await app.request('/settings/send', { headers: { cookie } })).text()).toContain('AI 답변 대상 기간')
    await app.request('/settings', form(cookie, 'maxSendPerDay=20&answerFooter=&questionWindowDays=7'))
    expect((await getSettings(db)).questionWindowDays).toBe(7)
    await app.request('/settings', form(cookie, 'maxSendPerDay=20&answerFooter=&questionWindowDays=999'))
    expect((await getSettings(db)).questionWindowDays).toBe(60)
    await app.request('/settings', form(cookie, 'maxSendPerDay=20&answerFooter=&questionWindowDays=abc'))
    expect((await getSettings(db)).questionWindowDays).toBe(3)
  })

  it('내 답과 사람이 나중에 단 답을 나란히 비교하고, 서버의 Lexical JSON 답변은 평문으로 읽는다', async () => {
    const { app, db, deps, questions } = await setup([question({ id: 1 }), question({ id: 2 })])
    const { saveSettings } = await import('./store.js')
    const { submitReply } = await import('./reply.js')
    await saveSettings(db, { readOnly: false })
    await submitReply(deps, { challengeId: 10, questionId: 1, body: 'AI 가 쓴 답1', mode: 'draft' })
    await submitReply(deps, { challengeId: 10, questionId: 2, body: 'AI 가 쓴 답2', mode: 'draft' })

    let r = await call(app, 'compare_with_human_answers', {})
    expect(r.body).toMatchObject({ found: 0, checked: 2 }) // 아직 사람이 답하지 않았다

    questions.set(1, question({ id: 1, answerStatus: 'COMPLETED', answer: lexical('사람이 단 답1') }))
    r = await call(app, 'compare_with_human_answers', {})
    expect(r.body.found).toBe(1)
    expect(r.body.pairs[0]).toMatchObject({ questionId: 1, myAnswer: 'AI 가 쓴 답1', humanAnswer: '사람이 단 답1\n두 번째 줄', questionContent: '환불하고 싶어요' })

    const q = await call(app, 'get_question', { challengeId: 10, questionId: 1 })
    expect(q.body.answer).toBe('사람이 단 답1\n두 번째 줄') // 다른 도구도 평문으로 준다
    expect(q.body.answeredByAi).toBe(false) // 필드가 없던 서버 응답은 사람 답변으로 본다

    // 서버가 AI 답변으로 표시한 것은 사람 답변 기준 학습에서 제외한다
    questions.set(2, question({ id: 2, answerStatus: 'COMPLETED', answer: 'AI 가 남긴 답', answeredByAi: true, answeredAt: '2026-11-30T01:00:00' }))
    r = await call(app, 'compare_with_human_answers', {})
    expect(r.body.found).toBe(1)
    expect(r.body.pairs.map((p: { questionId: number }) => p.questionId)).toEqual([1])
    expect((await call(app, 'get_question', { challengeId: 10, questionId: 2 })).body).toMatchObject({ answeredByAi: true, answeredAt: '2026-11-30T01:00:00' })
  })
})
