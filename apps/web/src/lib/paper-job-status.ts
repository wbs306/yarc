/**
 * Paper processing status shown in the UI: the task chip tracks the current
 * round of parse/embedding/metadata jobs from `paper-status` events, and the
 * library list flags papers whose processing is unfinished or failed.
 */

export const PAPER_JOB_STAGES: Record<string, string> = {
  parse_pdf: 'PDF 解析',
  generate_embedding: '向量生成',
  enrich_metadata: '元数据补全',
  refresh_metadata: '元数据刷新',
  extract_abstract: '摘要提取',
}

/** Display label for a backend task type (job queue `type`). */
export const taskTypeLabel = (type: string) =>
  PAPER_JOB_STAGES[type] || (type === 'summarize' ? '论文总结' : type)

export interface PaperJobStatus {
  paperId: string
  jobType: string
  status: string
  failed: boolean
  error?: string
  at?: string
}

export type PaperJobMap = Record<string, PaperJobStatus>

export interface PaperJobEvent {
  paperId: string
  jobType: string
  status: string
  error?: string
  at?: string
}

const terminalStatuses = new Set(['completed', 'failed'])

export const isTerminalJobStatus = (status: string) => terminalStatuses.has(status)

/**
 * Apply one job event. A job that starts after every tracked job has finished
 * begins a new round, so the chip only counts the current batch of work.
 */
export function applyPaperJobEvent(jobs: PaperJobMap, event: PaperJobEvent): PaperJobMap {
  const tracked = Object.values(jobs)
  const roundFinished = tracked.length > 0 && tracked.every((job) => isTerminalJobStatus(job.status))
  const base = !isTerminalJobStatus(event.status) && roundFinished ? {} : jobs
  const failed = event.status === 'failed'
  return {
    ...base,
    [`${event.paperId}:${event.jobType}`]: {
      paperId: event.paperId,
      jobType: event.jobType,
      status: event.status,
      failed,
      error: failed ? event.error : undefined,
      at: event.at,
    },
  }
}

export function countPaperJobs(jobs: PaperJobMap) {
  const values = Object.values(jobs)
  const finished = values.filter((job) => isTerminalJobStatus(job.status)).length
  const failed = values.filter((job) => job.failed).length
  return { total: values.length, finished, failed, succeeded: finished - failed, active: values.length - finished }
}

export interface PaperProcessingState {
  parseStatus?: string
  embeddingStatus?: string
  metadata?: Record<string, unknown> | null
}

export interface PaperProcessingBadge {
  label: string
  tone: 'processing' | 'failed'
  title: string
}

const MAX_REASON_LENGTH = 400

/** Reason of the last failed MinerU parse (stored by the job queue in metadata.jobError). */
export function lastParseError(paper: PaperProcessingState): string {
  const jobError = paper.metadata?.jobError as { type?: unknown; message?: unknown } | undefined
  if (jobError?.type !== 'parse_pdf' || typeof jobError.message !== 'string') return ''
  const message = jobError.message.trim()
  return message.length > MAX_REASON_LENGTH ? `${message.slice(0, MAX_REASON_LENGTH)}…` : message
}

const RETRY_HINT = '可右键「重新解析」重试'

/** Badge for a library row, or null when parsing and embedding are complete. */
export function processingBadgeFor(paper: PaperProcessingState): PaperProcessingBadge | null {
  switch (paper.parseStatus) {
    case 'failed': {
      const reason = lastParseError(paper)
      return { label: '解析失败', tone: 'failed', title: `MinerU 解析失败${reason ? `：${reason}` : ''}\n${RETRY_HINT}` }
    }
    case 'processing': return { label: '解析中', tone: 'processing', title: 'MinerU 正在解析' }
    case 'pending': return { label: '待解析', tone: 'processing', title: '等待 MinerU 解析' }
    case 'completed': break
    // Temporary papers and unknown states are not library processing states.
    default: return null
  }
  switch (paper.embeddingStatus) {
    case 'failed': return { label: '向量失败', tone: 'failed', title: `向量生成失败，语义检索暂不可用\n${RETRY_HINT}` }
    case 'processing': return { label: '向量生成中', tone: 'processing', title: '正在生成向量' }
    case 'pending': return { label: '待向量化', tone: 'processing', title: '等待生成向量' }
    default: return null
  }
}
