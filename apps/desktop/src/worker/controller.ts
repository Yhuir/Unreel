import type { Job, Reply, WorkerRequest, WorkerMessage } from '../shared/contracts'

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
      const messageText = /must_keep/.test(detail)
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
