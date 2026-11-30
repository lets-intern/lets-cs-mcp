import type { Db } from './db.js'
import { answerToText, normalizeDateTime, sinceKst, textToLexical, todayKst } from './dates.js'
import type { LetsApi, Question } from './lets-api.js'
import {
  countIntendedSendToday,
  existingPolicyIds,
  countRepliesToday,
  findOpenReply,
  getReply,
  getSettings,
  getTemplate,
  insertReply,
  listRepliesMissingQuestionDate,
  setQuestionCreatedAt,
  templateStatus,
  updateReply,
  type Template,
} from './store.js'

export type Deps = { db: Db; api: LetsApi; now: () => Date }

export type ReplyResult =
  | { ok: true; status: 'draft' | 'simulated' | 'saved' | 'sent'; replyId: number; note?: string }
  | { ok: false; reason: string }

const fail = (reason: string): ReplyResult => ({ ok: false, reason })

const isAnswered = (q: Question) => q.answerStatus === 'COMPLETED' || Boolean(q.answer?.trim())

export const withFooter = (body: string, footer: string) => (footer.trim() ? `${body}\n\n${footer.trim()}` : body)

// 유저에게 답변이 나가는 유일한 통로다. 디버깅 모드에서는 어떤 호출도 여기서 막힌다.
// 설정을 보내기 직전에 다시 읽어서, 호출한 쪽이 들고 있던 값이 오래됐어도 막는다.
async function deliverAnswer(deps: Deps, challengeId: number, questionId: number, answer: string): Promise<void> {
  const { debugMode } = await getSettings(deps.db)
  if (debugMode) throw new Error('디버깅 모드에서는 유저에게 답변을 보낼 수 없다')
  // 서버에는 어드민 편집기 형식(Lexical)으로 저장한다. 노출은 켜지 않는다. 노출은 어드민에서 사람이 정한다.
  await deps.api.saveAnswer(challengeId, questionId, textToLexical(answer))
}

// 수강생에게 보이게 켜는 유일한 통로다. 자동 전송 조건을 통과한 답변에만 부른다. 디버깅 모드에서는 막힌다.
async function exposeAnswer(deps: Deps, challengeId: number, questionId: number): Promise<void> {
  const { debugMode } = await getSettings(deps.db)
  if (debugMode) throw new Error('디버깅 모드에서는 노출을 켤 수 없다')
  await deps.api.setVisibility(challengeId, questionId, true)
}

export type SubmitInput = {
  challengeId: number
  questionId: number
  body: string
  templateId?: number
  // 답변을 쓸 때 근거로 삼은 정책 문서 번호. 없는 번호는 버린다
  policyIds?: number[]
  mode: 'draft' | 'send'
}

type Decision = { intended: 'draft' | 'send'; reason?: string }

// 이 답변이 운영에서 어떻게 처리될지 정한다. 디버깅 모드에서도 같은 기준으로 판단해 기록에 남긴다.
async function decide(
  deps: Deps,
  input: SubmitInput,
  template: Template | null,
  settings: Awaited<ReturnType<typeof getSettings>>,
): Promise<Decision> {
  if (input.mode === 'draft') return { intended: 'draft', reason: 'mode=draft 로 요청됨' }
  const today = todayKst(deps.now())
  // 디버깅에서는 자동 전송 테스트 스위치를, 운영에서는 자동 전송 스위치를 본다. 둘은 따로 켜고 끈다.
  if (settings.debugMode ? !settings.debugAutoSendTest : !settings.autoSendEnabled) {
    return { intended: 'draft', reason: settings.debugMode ? '자동 전송 테스트가 꺼져 있다' : '자동 전송이 꺼져 있다' }
  }
  if (!template) return { intended: 'draft', reason: 'templateId 가 없거나 템플릿을 찾지 못했다' }
  if (templateStatus(template, today) !== 'active') return { intended: 'draft', reason: '유효하지 않은 템플릿이다' }
  if (template.challengeId !== null && template.challengeId !== input.challengeId) {
    return { intended: 'draft', reason: '다른 챌린지용 템플릿이다' }
  }
  if (!template.autoSend) return { intended: 'draft', reason: '이 템플릿은 자동 전송이 허용되지 않는다' }
  const used = settings.debugMode
    ? await countIntendedSendToday(deps.db, today)
    : await countRepliesToday(deps.db, today, 'sent')
  if (used >= settings.maxSendPerDay) return { intended: 'draft', reason: '오늘 전송 상한에 도달했다' }
  return { intended: 'send' }
}

// MCP 의 reply_question 이 부른다. 읽기 전용이면 아무것도 쓰지 않는다.
export async function submitReply(deps: Deps, input: SubmitInput): Promise<ReplyResult> {
  const { db, api, now } = deps
  const settings = await getSettings(db)
  if (settings.readOnly) return fail('읽기 전용 모드라 답변을 쓸 수 없다')

  const body = input.body.trim()
  if (!body) return fail('본문이 비어 있다')
  if (body.includes('{{')) return fail('치환되지 않은 {{변수}} 가 남아 있다')

  const open = await findOpenReply(db, input.questionId)
  if (open?.status === 'sent' || open?.status === 'saved') return fail('이미 전송한 문의다')

  const question = await api.getQuestion(input.challengeId, input.questionId)
  if (isAnswered(question)) return fail('이미 답변이 달린 문의다')

  // 너무 오래된 문의에는 답하지 않는다. 접수일이 오늘 포함 questionWindowDays 일 안이어야 한다.
  const receivedAt = normalizeDateTime(question.createDate)
  if (receivedAt && receivedAt.slice(0, 10) < sinceKst(now(), settings.questionWindowDays)) {
    return fail(`AI 답변 대상 기간(최근 ${settings.questionWindowDays}일) 밖의 문의다`)
  }

  const template = input.templateId ? await getTemplate(db, input.templateId) : null
  const policyIds = await existingPolicyIds(db, input.policyIds ?? [])
  const { intended, reason } = await decide(deps, input, template, settings)

  const base = {
    questionId: input.questionId,
    challengeId: input.challengeId,
    templateId: input.templateId ?? null,
    error: null,
    userName: question.userName ?? null,
    questionTitle: question.title ?? null,
    questionContent: question.content ?? null,
    questionCreatedAt: normalizeDateTime(question.createDate),
    challengeTitle: question.challengeTitle ?? null,
    templateTitle: template?.title ?? null,
    intended,
    policyIds,
  }
  const upsert = async (status: 'draft' | 'simulated' | 'saved' | 'sent', text: string, note: string) =>
    open
      ? updateReply(
          db,
          open.id,
          { status, body: textToLexical(text), templateId: input.templateId ?? null, templateTitle: template?.title ?? null, intended, note, policyIds, questionCreatedAt: base.questionCreatedAt },
          now(),
        )
      : insertReply(db, { ...base, status, body: textToLexical(text), note }, now())

  const finalBody = intended === 'send' || !settings.debugMode ? withFooter(body, settings.answerFooter) : body

  if (settings.debugMode) {
    // 유저에게는 보내지 않는다. 문의와 템플릿, 쓴 답변, 운영이었다면 어떻게 됐을지를 남긴다.
    const note =
      intended === 'send'
        ? `운영이었다면 자동 전송으로 노출 (템플릿 #${input.templateId}). 디버깅 모드라 서버에 저장하지 않음`
        : `운영이었다면 어드민에 비노출로 저장: ${reason}`
    const row = await upsert('simulated', finalBody, note)
    return { ok: true, status: 'simulated', replyId: row.id, note: '디버깅 모드라 서버에 저장하지 않고 이 서버에 기록만 했다' }
  }

  // 운영 모드: 답변을 어드민 서버에 저장한다. 저장한 답변은 비노출이라 수강생에게는 안 보인다.
  // 자동 전송 조건을 통과한 답변만 이어서 노출을 켜서 수강생에게 보낸다. 나머지는 어드민에서 사람이 노출을 정한다.
  try {
    await deliverAnswer(deps, input.challengeId, input.questionId, finalBody)
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    if (!open) await insertReply(db, { ...base, status: 'failed', body: textToLexical(body), error, note: '렛츠 API 호출 실패' }, now())
    return fail(`저장 실패: ${error}`)
  }
  if (intended === 'send') {
    try {
      await exposeAnswer(deps, input.challengeId, input.questionId)
    } catch (e) {
      // 저장은 됐고 노출만 못 켠 것이다. 수강생에게는 안 보이는 안전한 쪽이라 어드민에서 노출하면 된다.
      const error = e instanceof Error ? e.message : String(e)
      const row = await upsert('saved', finalBody, `자동 노출 실패라 비노출 상태다. 어드민에서 노출해야 한다: ${error}`)
      return { ok: true, status: 'saved', replyId: row.id, note: `어드민에 비노출로 저장했다. 자동 노출은 실패했다: ${error}` }
    }
    const row = await upsert('sent', finalBody, `자동 전송으로 노출함 (템플릿 #${input.templateId})`)
    return { ok: true, status: 'sent', replyId: row.id, note: '자동 전송 조건을 통과해 노출까지 켰다. 수강생에게 보인다' }
  }
  const row = await upsert('saved', finalBody, reason ? `어드민에 비노출로 저장함: ${reason}` : '어드민에 비노출로 저장함')
  return { ok: true, status: 'saved', replyId: row.id, note: '어드민에 비노출로 저장했다. 수강생에게 보일지는 어드민에서 사람이 정한다' }
}

// 대시보드에서 사람이 초안을 실제로 보낼 때. 자동 전송 조건은 보지 않지만
// 읽기 전용, 디버깅 모드, 이미 답변된 문의는 막는다. 디버깅 기록은 보낼 수 없다.
export async function sendDraft(deps: Deps, replyId: number): Promise<ReplyResult> {
  const { db, api, now } = deps
  const settings = await getSettings(db)
  if (settings.readOnly) return fail('읽기 전용 모드라 보낼 수 없다')
  if (settings.debugMode) return fail('디버깅 모드라 유저에게 보낼 수 없다')

  const reply = await getReply(db, replyId)
  if (!reply || reply.status !== 'draft') return fail('보낼 수 있는 초안이 아니다')

  const question = await api.getQuestion(reply.challengeId, reply.questionId)
  if (isAnswered(question)) return fail('그 사이 답변이 달렸다. 초안을 버려야 한다')

  const payload = withFooter(answerToText(reply.body) ?? '', settings.answerFooter)
  try {
    await deliverAnswer(deps, reply.challengeId, reply.questionId, payload)
  } catch (e) {
    return fail(`전송 실패: ${e instanceof Error ? e.message : String(e)}`)
  }
  const row = await updateReply(db, reply.id, { status: 'saved', body: textToLexical(payload), note: '어드민에 비노출 답변으로 저장함 (대시보드에서 사람이 보냄)' }, now())
  return { ok: true, status: 'saved', replyId: row.id }
}

export async function discardDraft(deps: Deps, replyId: number): Promise<boolean> {
  const reply = await getReply(deps.db, replyId)
  if (!reply || reply.status !== 'draft') return false
  await updateReply(deps.db, reply.id, { status: 'discarded' }, deps.now())
  return true
}

// 문의 접수일을 저장하기 전에 만든 기록에 접수일을 채운다. 한 번에 limit 건까지 렛츠 API 에서 문의를 읽어 온다.
export async function backfillQuestionDates(deps: Deps, limit = 40): Promise<{ filled: number; failed: number }> {
  let filled = 0
  let failed = 0
  for (const r of await listRepliesMissingQuestionDate(deps.db, limit)) {
    try {
      const q = await deps.api.getQuestion(r.challengeId, r.questionId)
      const at = normalizeDateTime(q.createDate)
      if (at) {
        await setQuestionCreatedAt(deps.db, r.id, at)
        filled++
      } else failed++
    } catch {
      failed++
    }
  }
  return { filled, failed }
}
