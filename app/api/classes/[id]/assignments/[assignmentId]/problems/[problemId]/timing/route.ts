/**
 * 班级作业题目计时（前端计时 / 服务端记账）
 *
 * POST body: { action, elapsedMs?, isPaused? }
 *   - 前端在打开、每 15s、切题、关闭页面时上报快照
 *   - action 仅用于兼容旧客户端；服务端统一按 syncTiming 处理
 *   - elapsedMs 缺省时只更新状态（不改变已记录用时）
 *
 * GET：返回已记录的 progress（不再实时推算）
 *
 * 权限：班级成员 + 作业存在 + 题目属于作业 + 作业时间窗口
 */
import { withApi, ok, readJson, throw400, throw403, throw404, ApiError } from '@/lib/api/withApi'
import { isObjectId } from '@/lib/api/validation'
import {
  findClassAssignment,
  getCurrentClassMember,
  getAssignmentStatus,
} from '@/lib/class/service'
import { syncTiming, getProgress } from '@/lib/gamification/timing'

type TimingAction = 'start' | 'pause' | 'resume' | 'heartbeat' | 'sync'

async function validateTimingContext(
  classId: string,
  assignmentId: string,
  problemId: string,
  userId: string
) {
  if (!isObjectId(classId) || !isObjectId(assignmentId) || !isObjectId(problemId)) {
    throw400('INVALID_ID', '无效的 ID')
  }
  const member = await getCurrentClassMember(classId, userId)
  if (!member) throw403('只有班级成员可以进行作业计时')

  const assignment = await findClassAssignment(assignmentId, classId)
  if (!assignment) throw404('作业不存在')
  if (!assignment?.problemIds?.includes(problemId)) throw404('题目不属于该作业')

  const status = getAssignmentStatus(assignment?.startTime, assignment?.endTime)
  return { assignment, member, status }
}

export const POST = withApi.auth(async (req, ctx, { user }) => {
  const { id, assignmentId, problemId } = ctx.params
  const { assignment, status } = await validateTimingContext(id, assignmentId, problemId, user.id)

  const body = await readJson<{ action?: TimingAction; elapsedMs?: number; isPaused?: boolean }>(
    req
  )
  const action = body.action
  const allowed: TimingAction[] = ['start', 'pause', 'resume', 'heartbeat', 'sync']
  if (action != null && !allowed.includes(action)) {
    throw400('INVALID_ACTION', "action 必须为 'sync' | 'start' | 'pause' | 'resume' | 'heartbeat'")
  }

  if (
    typeof body.elapsedMs === 'number' &&
    (body.elapsedMs < 0 || !Number.isFinite(body.elapsedMs))
  ) {
    throw400('INVALID_ELAPSED', 'elapsedMs 必须是非负数字')
  }

  if (status === 'upcoming') {
    throw new ApiError('ASSIGNMENT_NOT_STARTED', '作业尚未开始', 403)
  }

  const endMs = assignment?.endTime ? new Date(assignment.endTime).getTime() : null
  // 作业结束后：强制暂停并按 endTime 封顶（服务端只截断，不增长）
  const paused = status === 'ended' || body.isPaused === true || action === 'pause'

  const progress = await syncTiming(assignmentId, problemId, user.id, body.elapsedMs, paused, endMs)
  return ok({ action: action ?? 'sync', progress })
})

export const GET = withApi.auth(async (req, ctx, { user }) => {
  const { id, assignmentId, problemId } = ctx.params
  await validateTimingContext(id, assignmentId, problemId, user.id)
  const progress = await getProgress(assignmentId, problemId, user.id)
  return ok({ progress })
})
