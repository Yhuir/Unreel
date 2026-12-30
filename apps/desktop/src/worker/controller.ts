import { CloudError } from '@unreel/core'
import { accountDisabled, accountRateLimited } from '../shared/account-messages'
import type { Job, Reply, WorkerRequest, WorkerMessage } from '../shared/contracts'

function cloudMessage({ status, refunded }: CloudError) {
  if (refunded) return '云端选片失败，积分已退回。'
  switch (status) {
    case 400:
      return '请检查素材缩略图和成片时长。'
    case 401:
      return '登录已过期，请重新登录云端账号。'
    case 402:
      return '积分不足，请充值或选择较短的成片档位。'
    case 403:
      return accountDisabled
    case 409:
      return '该请求已处理，请勿重复提交。'
    case 413:
      return '缩略图总量过大，请减少素材后重试。'
    case 429:
      return accountRateLimited
    default:
      return '云端请求未完成，请核对账号余额后重试。'
  }
}

function failureMessage(job: Job, error: unknown) {
  const detail = error instanceof Error ? error.message : ''
  if (job.type === 'importMusic') return '请选择有声音的 MP3、WAV 或 M4A 文件，时长为 5 秒至 30 分钟。'
  if (/Music changed/.test(detail)) return '配乐文件已变更，请重新导入。'
  if (/Music cues too close/.test(detail)) return '切歌间隔过短，请调整分镜或重新选择配乐。'
  if (error instanceof CloudError) return cloudMessage(error)
  if (detail === 'Cover already exists') return '同名封面已存在，请另选文件名或单独导出封面。'
  if (/Invalid copy slot|Shot too short for copy/.test(detail))
    return '文案与当前分镜不匹配，请检查镜头和文字。'
  if (/must_keep/.test(detail)) return '必留素材不可用，请检查原片或取消标记。'
  if (/Cached photo is missing|Source changed since scan/.test(detail))
    return '素材或照片缓存已变更，请重新导入。'
  if (/distinct usable|eligible clips/.test(detail)) return '至少需要两个不同的可用镜头。'
  if (/ffmpeg ENOENT|ffprobe ENOENT/.test(detail)) return '找不到视频工具，请检查 FFmpeg 安装。'
  if (/replace an input/.test(detail)) return '请另选保存位置，以免覆盖原片。'
  if (/provider|API|model|director|HTTP/i.test(detail))
    return '选片服务暂时不可用，请检查设置或切换本地模式。'
  return '未能完成操作，请检查素材、可用空间和视频工具后重试。'
}

export type Execute = (job: Job, cache: string, signal: AbortSignal) => Promise<Reply>
export function controller(execute: Execute, send: (message: WorkerMessage) => void) {
  let active: AbortController | undefined
  return async (message: WorkerRequest) => {
    if (message.type === 'cancel') {
      active?.abort()
      return
    }
    if (active) throw new Error('任务仍在运行')
    active = new AbortController()
    let reply: Reply
    try {
      reply = await execute(message.job, message.cache, active.signal)
    } catch (error) {
      const messageText = failureMessage(message.job, error)
      reply = active.signal.aborted ? { type: 'cancelled' } : { type: 'error', message: messageText }
    } finally {
      active = undefined
    }
    send({ type: 'result', reply })
  }
}
