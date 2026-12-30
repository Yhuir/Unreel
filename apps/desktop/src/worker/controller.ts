import { CloudError } from '@unreel/core'
import type { Job, Reply, WorkerRequest, WorkerMessage } from '../shared/contracts'

function cloudMessage({ status, refunded }: CloudError) {
  if (refunded) return '云端选片失败，积分已退回。'
  switch (status) {
    case 400:
      return '请检查素材缩略图和成片时长。'
    case 401:
      return '登录已过期，请在设置中重新登录。'
    case 402:
      return '积分不足，请充值或选择较短的成片档位。'
    case 409:
      return '该请求已处理，请勿重复提交。'
    case 413:
      return '缩略图总量过大，请减少素材后重试。'
    default:
      return '云端请求未完成，请在设置中核对余额后重试。'
  }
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
      const detail = error instanceof Error ? error.message : ''
      const messageText =
        error instanceof CloudError
          ? cloudMessage(error)
          : detail === 'Cover already exists'
            ? '同名封面已存在，请另选文件名或单独导出封面。'
            : /Invalid copy slot|Shot too short for copy/.test(detail)
              ? '文案与当前分镜不匹配，请检查镜头和文字。'
              : /must_keep/.test(detail)
                ? '必留素材不可用，请检查原片或取消标记。'
                : /distinct usable|eligible clips/.test(detail)
                  ? '至少需要两个不同的可用镜头。'
                  : /ffmpeg ENOENT|ffprobe ENOENT/.test(detail)
                    ? '找不到视频工具，请检查 FFmpeg 安装。'
                    : /replace an input/.test(detail)
                      ? '请另选保存位置，以免覆盖原片。'
                      : /provider|API|model|director|HTTP/i.test(detail)
                        ? '选片服务暂时不可用，请检查设置或切换本地模式。'
                        : '未能完成操作，请检查素材、可用空间和视频工具后重试。'
      reply = active.signal.aborted ? { type: 'cancelled' } : { type: 'error', message: messageText }
    } finally {
      active = undefined
    }
    send({ type: 'result', reply })
  }
}
