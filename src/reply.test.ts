import { describe, expect, it } from 'vitest'
import { answerToText } from './dates.js'
import { backfillQuestionDates, discardDraft, sendDraft, submitReply } from './reply.js'
import { createTemplate, getReply, getSettings, insertReply, saveSettings, type TemplateFields } from './store.js'
import { NOW, question, setup } from './test-helpers.js'

const tpl = (over: Partial<TemplateFields> = {}): TemplateFields => ({
  title: '환불',
  situation: '환불 문의',
  body: '환불 가능 범위를 안내한다',
  challengeId: null,
  validFrom: null,
  validUntil: null,
  autoSend: true,
  priority: 0,
  ...over,
})

const input = { challengeId: 10, questionId: 1, body: '홍길동님, 부분 환불만 가능합니다', mode: 'send' as const }

// 예전 방식으로 만든 초안(평문 본문). 지금은 운영에서 초안이 만들어지지 않지만 남아 있을 수 있다.
const legacyDraft = (deps: Parameters<typeof insertReply>[0] extends infer D ? { db: D } : never, questionId = 1) =>
  insertReply(
    deps.db,
    { questionId, challengeId: 10, templateId: null, status: 'draft', body: '홍길동님, 부분 환불만 가능합니다', error: null, userName: null, questionTitle: null, note: null,
      questionContent: null, questionCreatedAt: null, challengeTitle: null, templateTitle: null, intended: 'draft', policyIds: [] },
    NOW,
  )

// 실제 전송 경로를 시험할 때: 읽기 전용과 디버깅 모드를 끈다.
const live = { readOnly: false, debugMode: false }

describe('기본 상태', () => {
  it('처음에는 읽기 전용이고 디버깅 모드가 켜져 있다', async () => {
    const { deps, saved } = await setup()
    expect(await getSettings(deps.db)).toMatchObject({ readOnly: true, debugMode: true, autoSendEnabled: false })
    expect(await submitReply(deps, input)).toEqual({ ok: false, reason: '읽기 전용 모드라 답변을 쓸 수 없다' })
    expect(saved).toHaveLength(0)
  })
})

describe('디버깅 모드', () => {
  it('어떤 mode 로 불러도 유저에게 보내지 않고, 문의와 템플릿과 답변을 기록한다', async () => {
    const { deps, saved } = await setup()
    await saveSettings(deps.db, { readOnly: false, autoSendEnabled: true, answerFooter: '렛츠커리어 드림' })
    const t = await createTemplate(deps.db, tpl(), NOW)

    const r = await submitReply(deps, { ...input, templateId: t.id })
    expect(r).toMatchObject({ ok: true, status: 'simulated' })
    expect(saved).toHaveLength(0)

    const row = await getReply(deps.db, (r as { replyId: number }).replyId)
    expect(row).toMatchObject({
      status: 'simulated',
      intended: 'send',
      templateId: t.id,
      templateTitle: '환불',
      questionContent: '환불하고 싶어요',
      challengeTitle: '11월 챌린지',
      userName: '홍길동',
    })
    // DB 에도 어드민 편집기와 같은 Lexical 형식으로 저장하고, 읽을 때 텍스트로 바꾼다
    expect(JSON.parse(row!.body).root.type).toBe('root')
    expect(answerToText(row!.body)).toBe('홍길동님, 부분 환불만 가능합니다\n\n렛츠커리어 드림')
    expect(row?.note).toContain('운영이었다면 자동 전송으로 노출')
  })

  it('draft 로 불러도 디버깅 기록이 되고, 운영이었다면 초안이었다고 남는다', async () => {
    const { deps, saved } = await setup()
    await saveSettings(deps.db, { readOnly: false })
    const r = await submitReply(deps, { ...input, mode: 'draft' })
    expect(r).toMatchObject({ ok: true, status: 'simulated' })
    const row = await getReply(deps.db, (r as { replyId: number }).replyId)
    expect(row?.intended).toBe('draft')
    expect(answerToText(row!.body)).toBe('홍길동님, 부분 환불만 가능합니다')
    expect(row?.note).toBe('운영이었다면 어드민에 비노출로 저장: mode=draft 로 요청됨')
    expect(saved).toHaveLength(0)
  })

  it('운영의 자동 전송이 꺼져 있어도 디버깅 테스트가 켜져 있으면 템플릿 단위로 판단한다', async () => {
    const { deps, visibility } = await setup([question({ id: 1 }), question({ id: 2 })])
    await saveSettings(deps.db, { readOnly: false })
    expect(await getSettings(deps.db)).toMatchObject({ debugAutoSendTest: true, autoSendEnabled: false })
    const auto = await createTemplate(deps.db, tpl({ autoSend: true }), NOW)
    const manual = await createTemplate(deps.db, tpl({ title: '수동', autoSend: false }), NOW)

    const a = await submitReply(deps, { ...input, questionId: 1, templateId: auto.id })
    const b = await submitReply(deps, { ...input, questionId: 2, templateId: manual.id })
    expect((await getReply(deps.db, (a as { replyId: number }).replyId))?.intended).toBe('send')
    const rowB = await getReply(deps.db, (b as { replyId: number }).replyId)
    expect(rowB?.intended).toBe('draft')
    expect(rowB?.note).toContain('자동 전송이 허용되지 않는다')
    expect(visibility).toHaveLength(0) // 디버깅에서는 노출을 켜지 않는다
  })

  it('디버깅 자동 전송 테스트를 끄면 모두 어드민 비노출 저장이었을 것으로 기록한다', async () => {
    const { deps } = await setup()
    await saveSettings(deps.db, { readOnly: false, debugAutoSendTest: false })
    const t = await createTemplate(deps.db, tpl(), NOW)
    const r = await submitReply(deps, { ...input, templateId: t.id })
    const row = await getReply(deps.db, (r as { replyId: number }).replyId)
    expect(row?.intended).toBe('draft')
    expect(row?.note).toContain('자동 전송 테스트가 꺼져 있다')
  })

  it('템플릿 없이 써도 기록되고, 같은 문의는 한 건으로 갱신된다', async () => {
    const { deps } = await setup()
    await saveSettings(deps.db, { readOnly: false })
    const a = await submitReply(deps, { ...input, mode: 'draft' })
    const b = await submitReply(deps, { ...input, body: '고친 답변', mode: 'draft' })
    expect(a.ok && b.ok && a.replyId === b.replyId).toBe(true)
    const row = await getReply(deps.db, (b as { replyId: number }).replyId)
    expect(row?.templateTitle).toBeNull()
    expect(answerToText(row!.body)).toBe('고친 답변')
  })

  it('운영이었다면 자동 전송이었을 건수에도 하루 상한을 적용한다', async () => {
    const { deps } = await setup([question({ id: 1 }), question({ id: 2 })])
    await saveSettings(deps.db, { readOnly: false, maxSendPerDay: 1 })
    const t = await createTemplate(deps.db, tpl(), NOW)
    const a = await submitReply(deps, { ...input, questionId: 1, templateId: t.id })
    const b = await submitReply(deps, { ...input, questionId: 2, templateId: t.id })
    expect((await getReply(deps.db, (a as { replyId: number }).replyId))?.intended).toBe('send')
    const rowB = await getReply(deps.db, (b as { replyId: number }).replyId)
    expect(rowB?.intended).toBe('draft')
    expect(rowB?.note).toContain('상한')
  })

  it('남아 있는 초안도 디버깅 모드를 켜면 보낼 수 없다', async () => {
    const { deps, saved } = await setup()
    await saveSettings(deps.db, { ...live, debugMode: true })
    const draft = await legacyDraft(deps)
    expect(await sendDraft(deps, draft.id)).toEqual({ ok: false, reason: '디버깅 모드라 유저에게 보낼 수 없다' })
    expect(saved).toHaveLength(0)
  })

  it('디버깅 기록은 보내거나 버릴 수 없다', async () => {
    const { deps, saved } = await setup()
    await saveSettings(deps.db, { readOnly: false })
    const r = await submitReply(deps, { ...input, mode: 'draft' })
    if (!r.ok) throw new Error('record failed')
    await saveSettings(deps.db, { debugMode: false })
    expect((await sendDraft(deps, r.replyId)).ok).toBe(false)
    expect(await discardDraft(deps, r.replyId)).toBe(false)
    expect(saved).toHaveLength(0)
  })

  it('이미 답변이 달린 문의는 디버깅 중에도 기록하지 않는다', async () => {
    const { deps } = await setup([question({ answerStatus: 'COMPLETED', answer: '사람이 먼저 답함' })])
    await saveSettings(deps.db, { readOnly: false })
    expect(await submitReply(deps, input)).toEqual({ ok: false, reason: '이미 답변이 달린 문의다' })
  })
})

describe('운영 모드 (디버깅 모드 꺼짐)', () => {
  it('치환되지 않은 변수가 남으면 거부한다', async () => {
    const { deps } = await setup()
    await saveSettings(deps.db, live)
    expect((await submitReply(deps, { ...input, body: '{{userName}}님' })).ok).toBe(false)
  })

  it('자동 전송이 꺼져 있으면 draft 와 send 모두 어드민에 비노출로 저장하고 노출은 켜지 않는다', async () => {
    const { deps, saved, visibility } = await setup([question({ id: 1 }), question({ id: 2 })])
    await saveSettings(deps.db, { ...live, answerFooter: '렛츠커리어 드림' })
    const t = await createTemplate(deps.db, tpl(), NOW)
    for (const [id, mode] of [[1, 'draft'], [2, 'send']] as const) {
      const r = await submitReply(deps, { ...input, questionId: id, mode, templateId: t.id })
      expect(r).toMatchObject({ ok: true, status: 'saved' })
      const row = await getReply(deps.db, (r as { replyId: number }).replyId)
      expect(JSON.parse(row!.body).root.type).toBe('root')
      expect(answerToText(row!.body)).toBe('홍길동님, 부분 환불만 가능합니다\n\n렛츠커리어 드림')
    }
    expect(saved).toHaveLength(2)
    for (const s of saved) {
      expect(JSON.parse(s.answer).root.children.length).toBe(3) // 본문, 빈 줄, 푸터가 문단 하나씩
      expect(answerToText(s.answer)).toBe('홍길동님, 부분 환불만 가능합니다\n\n렛츠커리어 드림')
    }
    expect(visibility).toHaveLength(0)
  })

  it('자동 전송이 켜져 있고 템플릿 조건을 통과하면 저장한 뒤 노출까지 켠다', async () => {
    const { deps, saved, visibility } = await setup()
    await saveSettings(deps.db, { ...live, autoSendEnabled: true })
    const t = await createTemplate(deps.db, tpl(), NOW)
    const r = await submitReply(deps, { ...input, templateId: t.id })
    expect(r).toMatchObject({ ok: true, status: 'sent' })
    expect(saved).toHaveLength(1)
    expect(saved[0].answer.startsWith('{"root":{"children":[')).toBe(true)
    expect(visibility).toEqual([{ challengeId: 10, questionId: 1, isVisible: true }])
    expect(await submitReply(deps, { ...input, templateId: t.id })).toEqual({ ok: false, reason: '이미 전송한 문의다' })
  })

  it('자동 전송이 켜져 있어도 조건에 안 맞으면 비노출로만 저장한다', async () => {
    const { deps, saved, visibility } = await setup([question({ id: 1 }), question({ id: 2 }), question({ id: 3 }), question({ id: 4 })])
    await saveSettings(deps.db, { ...live, autoSendEnabled: true })
    const manual = await createTemplate(deps.db, tpl({ autoSend: false }), NOW)
    const expired = await createTemplate(deps.db, tpl({ validUntil: '2026-11-01' }), NOW)
    const other = await createTemplate(deps.db, tpl({ challengeId: 99 }), NOW)
    for (const [i, id] of [manual.id, expired.id, other.id].entries()) {
      expect(await submitReply(deps, { ...input, questionId: i + 1, templateId: id })).toMatchObject({ ok: true, status: 'saved' })
    }
    // 템플릿 없이 불러도 노출하지 않는다
    expect(await submitReply(deps, { ...input, questionId: 4 })).toMatchObject({ ok: true, status: 'saved' })
    expect(saved).toHaveLength(4)
    expect(visibility).toHaveLength(0)
  })

  it('노출을 켜지 못하면 저장은 유지하고 비노출 상태로 알려 준다', async () => {
    const { deps, saved, failVisibility } = await setup()
    await saveSettings(deps.db, { ...live, autoSendEnabled: true })
    const t = await createTemplate(deps.db, tpl(), NOW)
    failVisibility.value = true
    const r = await submitReply(deps, { ...input, templateId: t.id })
    expect(r).toMatchObject({ ok: true, status: 'saved' })
    expect((r as { note: string }).note).toContain('자동 노출은 실패했다')
    expect(saved).toHaveLength(1)
    expect((await getReply(deps.db, (r as { replyId: number }).replyId))?.status).toBe('saved')
  })

  it('이미 답변이 달린 문의는 거부한다', async () => {
    const { deps, saved } = await setup([question({ answerStatus: 'COMPLETED', answer: '사람이 먼저 답함' })])
    await saveSettings(deps.db, live)
    expect(await submitReply(deps, input)).toEqual({ ok: false, reason: '이미 답변이 달린 문의다' })
    expect(saved).toHaveLength(0)
  })

  it('하루 자동 전송 상한을 넘으면 노출하지 않고 비노출로만 저장한다', async () => {
    const { deps, saved, visibility } = await setup([question({ id: 1 }), question({ id: 2 })])
    await saveSettings(deps.db, { ...live, autoSendEnabled: true, maxSendPerDay: 1 })
    const t = await createTemplate(deps.db, tpl(), NOW)
    expect(await submitReply(deps, { ...input, questionId: 1, templateId: t.id })).toMatchObject({ status: 'sent' })
    const second = await submitReply(deps, { ...input, questionId: 2, templateId: t.id })
    expect(second).toMatchObject({ ok: true, status: 'saved' })
    expect((await getReply(deps.db, (second as { replyId: number }).replyId))?.note).toContain('상한')
    expect(saved).toHaveLength(2)
    expect(visibility).toHaveLength(1)
  })

  it('남아 있는 초안은 읽기 전용이 아닐 때만 보내고, 그 사이 답변이 달리면 막고, 버릴 수 있다', async () => {
    const { deps, saved, questions } = await setup()
    await saveSettings(deps.db, live)
    const draft = await legacyDraft(deps)

    await saveSettings(deps.db, { readOnly: true })
    expect((await sendDraft(deps, draft.id)).ok).toBe(false)
    await saveSettings(deps.db, { readOnly: false })

    questions.set(1, question({ answerStatus: 'COMPLETED', answer: '사람이 답함' }))
    expect((await sendDraft(deps, draft.id)).ok).toBe(false)
    expect(saved).toHaveLength(0)

    expect(await discardDraft(deps, draft.id)).toBe(true)
    questions.set(1, question())
    expect(await sendDraft(deps, draft.id)).toMatchObject({ ok: false })
  })

  it('남아 있는 초안을 보내면 푸터를 붙여 Lexical 로 어드민에 저장한다', async () => {
    const { deps, saved } = await setup()
    await saveSettings(deps.db, { ...live, answerFooter: '드림' })
    const draft = await legacyDraft(deps)
    expect(await sendDraft(deps, draft.id)).toMatchObject({ ok: true, status: 'saved' })
    expect(answerToText(saved[0].answer)).toBe('홍길동님, 부분 환불만 가능합니다\n\n드림')
    expect(JSON.parse((await getReply(deps.db, draft.id))!.body).root.type).toBe('root')
  })
})

describe('문의 접수일', () => {
  it('기록에 문의가 들어온 시각을 저장하고, 기록한 시각과 구분한다', async () => {
    const { deps } = await setup([question({ createDate: '2026-11-25T09:30:15.123456' })])
    await saveSettings(deps.db, { readOnly: false })
    const r = await submitReply(deps, { ...input, mode: 'draft' })
    const row = await getReply(deps.db, (r as { replyId: number }).replyId)
    expect(row?.questionCreatedAt).toBe('2026-11-25 09:30:15')
    expect(row?.createdAt).toBe('2026-11-27 10:00:00') // 기록한 시각은 지금(KST)
  })

  it('접수일이 없는 옛 기록에 접수일을 채우고, 문의를 읽지 못한 기록은 비워 둔다', async () => {
    const { deps } = await setup([question({ id: 1, createDate: '2026-11-20T08:00:00' })])
    const base = { challengeId: 10, templateId: null, status: 'simulated' as const, body: 'b', error: null, userName: null, questionTitle: null, note: null,
      questionContent: null, questionCreatedAt: null, challengeTitle: null, templateTitle: null, intended: 'draft' as const, policyIds: [] }
    const ok = await insertReply(deps.db, { ...base, questionId: 1 }, NOW)
    const gone = await insertReply(deps.db, { ...base, questionId: 404 }, NOW) // fake API 가 404 를 던진다
    expect(await backfillQuestionDates(deps)).toEqual({ filled: 1, failed: 1 })
    expect((await getReply(deps.db, ok.id))?.questionCreatedAt).toBe('2026-11-20 08:00:00')
    expect((await getReply(deps.db, gone.id))?.questionCreatedAt).toBeNull()
  })
})

describe('textToLexical', () => {
  it('줄마다 문단이 되고 읽으면 원래 텍스트가 나온다', async () => {
    const { textToLexical } = await import('./dates.js')
    const text = '안녕하세요.\n\n첫째 줄\n둘째 줄\n\n감사합니다'
    const json = JSON.parse(textToLexical(text))
    expect(json.root.children.map((c: { type: string }) => c.type)).toEqual(Array(6).fill('paragraph'))
    expect(json.root.children[1].children).toEqual([]) // 빈 줄은 빈 문단
    expect(answerToText(textToLexical(text))).toBe(text)
    expect(answerToText(textToLexical('\n가\r\n나\n'))).toBe('가\n나') // 앞뒤 빈 줄은 버리고 CRLF 는 줄바꿈으로
  })
})
