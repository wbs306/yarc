import { prisma } from '@yarc/db'
import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { access, mkdir } from 'node:fs/promises'
import { extname, join, relative, resolve } from 'node:path'
import { paperService } from './paper.service.js'
import { jobQueue } from './job-queue.service.js'
import { chatStreamControl } from '../lib/chat-stream-control.js'
import { sseHub } from '../lib/sse.js'
import { config } from '../lib/config.js'
import { llamaCppServiceManager } from '../lib/model-service-manager.js'
import { assertGlobalFilesPathSafe } from '../lib/global-files-path.js'
import { applyAgentWorkspaceEnv, ensureAgentWorkspace, readAgentSettings } from '../lib/agent-workspace.js'
import { getPiSessionMetadata, savePiSessionMetadata } from '../lib/pi-metadata.js'
import { restoreSessionLeaf } from '../lib/pi-session-leaf.js'
import { modelRefOf, resolveModelRef, toModelRef } from '../lib/model-ref.js'
import { DEFAULT_CHAT_SYSTEM_PROMPT } from '../lib/prompts.js'
import { agentInteractionRegistry } from '../lib/agent-interaction-registry.js'
import { liveFileService } from './live-file.service.js'
import { resolvePublicSharedFileReference } from './global-shared-file.service.js'
import { findProjectForAbsolutePath, resolveProjectPath } from '../lib/project-path.js'
import { persistFailedPromptIfMissing } from './pi-failed-turn.js'
import { emitYarcLibraryChange } from './yarc-library-events.js'
import { createYarcLibraryTools } from './yarc-library-tools.service.js'
import { PiRuntimeRegistry } from './pi-runtime-registry.js'
import { runJournalStore } from '../lib/pi-runtime/run-journal.js'
import { resolveLoadedSkillReadPath } from '../lib/pi-runtime/skill-read-path.js'
import { createSessionSettings } from '../lib/pi-runtime/session-settings.js'
import type { RuntimeToolExecutionContext, RuntimeToolHost } from '../lib/pi-runtime/protocol.js'
import type { AgentInteractionResponse, ChatEvent, PiComposerMirror, PiRuntimeKey } from '@yarc/shared'

// `off` is a session control, not a model/provider thinking level. Keep it
// out of model maps and capability lists; the chat UI adds it separately.
const DEFAULT_THINKING_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const
const PI_THINKING_LEVEL_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

const resolveSessionThinkingLevel = (options: {
  reasoningEffort?: string
  thinkingEnabled?: boolean
}): string => {
  const effort = options.reasoningEffort?.trim().toLowerCase()

  // New clients send thinkingEnabled=false for the UI's `off` choice. Keep
  // accepting the old `reasoningEffort: 'off'` shape for existing callers.
  if (options.thinkingEnabled === false) return 'off'
  if (options.thinkingEnabled === undefined && (!effort || effort === 'off')) return 'off'

  // An enabled request without an explicit level uses Pi's normal medium
  // default. Pi will clamp it to the selected model's supported levels.
  return effort && effort !== 'off' ? effort : 'medium'
}

const orderThinkingLevels = (levels: Iterable<string>): string[] => {
  const order = new Map<string, number>(PI_THINKING_LEVEL_ORDER.map((level, index) => [level, index]))
  return [...new Set(levels)].sort((a, b) => {
    const aOrder = order.get(a)
    const bOrder = order.get(b)
    if (aOrder != null && bOrder != null) return aOrder - bOrder
    if (aOrder != null) return -1
    if (bOrder != null) return 1
    return a.localeCompare(b)
  })
}

type AgentContextFile = { path: string; content: string }

// YARC's global data instructions apply to every chat. A research project's
// own AGENTS.md is additionally allowed, but repository-level YARC instructions
// must not leak into project conversations through ancestor discovery.
const filterAgentContextFiles = (
  base: { agentsFiles: AgentContextFile[] },
  workspace: { cwd: string; agentsMd: string },
) => {
  const allowedPaths = new Set([
    resolve(workspace.agentsMd),
    resolve(join(workspace.cwd, 'AGENTS.md')),
  ])
  return {
    agentsFiles: base.agentsFiles.filter(file => allowedPaths.has(resolve(file.path))),
  }
}

export class PiService {
  private piModule: any = null
  private modelRuntime: any = null
  private initialized = false
  private runtimeRegistry: PiRuntimeRegistry | null = null

  private async refreshPiState() {
    if (!this.piModule) return
    const { ModelRuntime } = this.piModule
    const agentWorkspace = await ensureAgentWorkspace()
    this.modelRuntime = await ModelRuntime.create({
      authPath: join(agentWorkspace.agentDir, 'auth.json'),
      modelsPath: join(agentWorkspace.agentDir, 'models.json'),
      modelsStorePath: join(agentWorkspace.agentDir, 'models-store.json'),
    })
  }

  /**
   * `off` is controlled by the session, not by a provider mapping. Older
   * models.json files may still contain `thinkingLevelMap.off`; hide that
   * legacy entry from the SDK model used by a chat session so setThinkingLevel
   * can always select the off state without mutating the user's config file.
   */
  private modelForSession(model: any): any {
    const map = model?.thinkingLevelMap
    if (!map || !Object.prototype.hasOwnProperty.call(map, 'off')) return model

    const thinkingLevelMap = Object.fromEntries(
      Object.entries(map).filter(([level]) => level !== 'off')
    )
    return {
      ...model,
      thinkingLevelMap: Object.keys(thinkingLevelMap).length ? thinkingLevelMap : undefined,
    }
  }

  // ── Pi session persistence ──────────────────────────────────────────────

  private async fileExists(path: string): Promise<boolean> {
    try { await access(path); return true } catch { return false }
  }

  private async hasCommittedAssistantEntry(sessionFile: string | undefined, entryIds: string[]): Promise<boolean> {
    if (!sessionFile || !entryIds.length || !(await this.fileExists(sessionFile))) return false
    try {
      await this.initPi()
      if (!this.piModule) return false
      const agentWorkspace = await ensureAgentWorkspace()
      const { SessionManager } = this.piModule
      const sessionManager = SessionManager.open(
        sessionFile,
        join(config.dataDir, '.pi', 'agent', 'sessions'),
        agentWorkspace.cwd,
      )
      return entryIds.some(entryId => {
        const entry = sessionManager.getEntry?.(entryId)
        return entry?.type === 'message' && entry.message?.role === 'assistant'
      })
    } catch {
      return false
    }
  }

  /** Read Pi session metadata from Conversation.metadata.pi.sessions[branchId]. */
  /** Save Pi session file path and leaf entry ID to Conversation.metadata.pi.sessions[branchId]. */
  private async savePiSessionInfo(
    conversationId: string,
    branchId: string,
    session: any
  ): Promise<void> {
    try {
      const sessionFile = session.sessionFile
      if (!sessionFile) return

      await savePiSessionMetadata(conversationId, branchId, {
        sessionFile,
        sessionId: session.sessionId,
        leafEntryId: session.sessionManager?.getLeafId?.() || null,
        model: modelRefOf(session.model) || null,
        thinkingLevel: session.thinkingLevel || null,
        updatedAt: new Date().toISOString(),
      })
    } catch (err) {
      console.warn('[PiService] savePiSessionInfo failed:', err)
    }
  }

  /**
   * Delete Pi session files associated with a conversation.
   * Called when a conversation is deleted to clean up disk.
   */
  async deleteSessionFiles(metadata: Record<string, unknown> | null | undefined): Promise<void> {
    const piSessions = (metadata as any)?.pi?.sessions
    if (!piSessions || typeof piSessions !== 'object') return

    const { unlink } = await import('node:fs/promises')
    for (const [branchId, info] of Object.entries(piSessions) as Array<[string, any]>) {
      const sessionFile = info?.sessionFile
      if (!sessionFile) continue
      try {
        if (await this.fileExists(sessionFile)) {
          await unlink(sessionFile)
          console.log(`[PiService] Deleted session file for branch ${branchId}: ${sessionFile}`)
        }
      } catch (err) {
        console.warn(`[PiService] Failed to delete session file ${sessionFile}:`, err)
      }
    }
  }

  /**
   * Resolve a SessionManager for a conversation branch.
   * - If Conversation.metadata.pi.sessions[branchId].sessionFile exists and the file is on disk,
   *   reopens the existing session (preserves Pi agent history, tool calls, compaction).
   * - Otherwise creates a new persistent session.
   * - Falls back to SessionManager.inMemory() when Pi is unavailable.
   */
  private async resolveSessionManager(
    conversationId: string | undefined,
    branchId: string | undefined,
    cwd: string
  ): Promise<any> {
    const { SessionManager } = this.piModule
    const sessionDir = join(config.dataDir, '.pi', 'agent', 'sessions')
    await mkdir(sessionDir, { recursive: true })

    if (!conversationId || !branchId) {
      return SessionManager.inMemory(cwd)
    }

    try {
      const info = await getPiSessionMetadata(conversationId, branchId)
      const sessionFile = info?.sessionFile
      if (sessionFile && await this.fileExists(sessionFile)) {
        console.log(`[PiService] Reopening Pi session: ${sessionFile}`)
        const sessionManager = SessionManager.open(sessionFile, sessionDir, cwd)
        restoreSessionLeaf(sessionManager, info?.leafEntryId)
        return sessionManager
      }
    } catch (err) {
      console.warn('[PiService] Failed to open existing session, creating new:', err)
    }

    console.log('[PiService] Creating new Pi session for branch', branchId)
    return SessionManager.create(cwd, sessionDir)
  }

  /**
   * Phase 2: Fork a Pi session for an edited-message branch.
   *
   * When a user edits a YARC message and creates a new branch, this method
   * forks the corresponding Pi session so the new branch gets its own session
   * file that shares history up to the fork point.
   *
   * @returns The new session file path, or null if forking is not possible
   *          (e.g. old data without Pi entry mapping).
   */
  async forkSessionForBranch(
    conversationId: string,
    sourceBranchId: string,
    forkFromParentEntryId: string
  ): Promise<string | null> {
    await this.initPi()
    if (!this.piModule) return null

    try {
      const info = await getPiSessionMetadata(conversationId, sourceBranchId)
      if (!info?.sessionFile || !(await this.fileExists(info.sessionFile))) return null

      const { SessionManager } = this.piModule
      const agentWorkspace = await ensureAgentWorkspace()
      const sessionDir = join(config.dataDir, '.pi', 'agent', 'sessions')
      await mkdir(sessionDir, { recursive: true })

      const sm = SessionManager.open(info.sessionFile, sessionDir, agentWorkspace.cwd)
      sm.branch(forkFromParentEntryId)
      const newSessionFile = sm.createBranchedSession(forkFromParentEntryId)
      return newSessionFile || null
    } catch (err) {
      console.warn('[PiService] forkSessionForBranch failed:', err)
      return null
    }
  }

  /** Filter models by enabledModels patterns from Pi settings. Returns all models if no patterns configured. */
  private async filterByEnabledModels<T extends { id: string; model?: string; provider?: string }>(models: T[]): Promise<T[]> {
    try {
      const settings = await readAgentSettings()
      const patterns: string[] = settings.enabledModels
      if (!Array.isArray(patterns) || patterns.length === 0) return models
      // Like Pi's own enabledModels scope, a pattern may target the bare model
      // id or the canonical `provider/modelId` reference.
      const matches = (candidates: string[]) =>
        patterns.some((pattern: string) => {
          if (candidates.includes(pattern)) return true
          const regex = new RegExp('^' + pattern.replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
          return candidates.some(candidate => regex.test(candidate))
        })
      return models.filter(m => matches([m.id, m.model || m.id, ...(m.provider ? [`${m.provider}/${m.id}`] : [])]))
    } catch {
      return models
    }
  }

  private async initPi() {
    applyAgentWorkspaceEnv()
    if (this.initialized) return

    try {
      this.piModule = await import('@earendil-works/pi-coding-agent')
      await this.refreshPiState()
      this.initialized = true
      console.log('[PiService] Pi SDK loaded successfully')
    } catch (err) {
      console.warn('[PiService] Pi SDK not available:', err)
      this.initialized = true
    }
  }

  private getRuntimeRegistry(): PiRuntimeRegistry {
    if (!this.runtimeRegistry) {
      this.runtimeRegistry = new PiRuntimeRegistry({
        systemPrompt: DEFAULT_CHAT_SYSTEM_PROMPT,
        createToolHost: (context) => this.createRuntimeToolHost(context),
      })
    }
    return this.runtimeRegistry
  }

  private async createRuntimeToolHost(context: RuntimeToolExecutionContext): Promise<RuntimeToolHost> {
    await this.initPi()
    if (!this.piModule) return { manifests: [], execute: async () => ({ content: [{ type: 'text', text: 'Pi SDK unavailable' }], isError: true }) }

    const agentWorkspace = await ensureAgentWorkspace()
    const dynamicInteractionContext = {
      get conversationId() { return context.getKey().conversationId },
      get branchId() { return context.getKey().branchId },
      get streamMessageId() { return context.getRunId() },
      cwd: context.cwd || agentWorkspace.cwd,
      emit: context.emit,
    }
    const yarcTools = this.filterChatTools(await this.createYarcTools(dynamicInteractionContext))
    const skillReadContext = new AsyncLocalStorage<readonly string[]>()
    const definitions = [...this.createWorkspaceToolOverrides(context.cwd || agentWorkspace.cwd, () => skillReadContext.getStore() || []), ...yarcTools]
    const byName = new Map(definitions.map((definition: any) => [definition.name, definition]))
    const manifests = definitions.map((definition: any) => ({
      name: String(definition.name),
      label: String(definition.label || definition.name),
      description: String(definition.description || ''),
      ...(definition.promptSnippet ? { promptSnippet: String(definition.promptSnippet) } : {}),
      ...(Array.isArray(definition.promptGuidelines) ? { promptGuidelines: definition.promptGuidelines.map(String) } : {}),
      parameters: JSON.parse(JSON.stringify(definition.parameters || {})),
      ...(definition.constrainedSampling ? { constrainedSampling: definition.constrainedSampling } : {}),
      ...(definition.executionMode ? { executionMode: definition.executionMode } : {}),
    }))

    return {
      manifests,
      execute: async (toolName, toolCallId, params, signal, onUpdate, resources) => {
        const definition: any = byName.get(toolName)
        if (!definition) throw new Error(`Unknown Runtime tool: ${toolName}`)
        this.emitAgentToolEvent('started', toolName, params)
        try {
          // Runtime-hosted custom tools execute outside an AgentSession, so
          // there is no ExtensionContext/sessionManager to pass to them.
          const result = await skillReadContext.run(resources?.skillFiles || [],
            () => definition.execute(toolCallId, params, signal, onUpdate))
          this.emitAgentToolEvent(result?.isError ? 'failed' : 'completed', toolName, params, result, !!result?.isError)
          return result
        } catch (err) {
          this.emitAgentToolEvent('failed', toolName, params, { content: [{ type: 'text', text: (err as Error).message }] }, true)
          throw err
        }
      },
    }
  }

  async disposeRuntimes(reason = 'api_shutdown'): Promise<void> {
    await this.runtimeRegistry?.disposeAll(reason)
    this.runtimeRegistry = null
  }

  async disposeConversationRuntime(conversationId: string, reason = 'conversation_deleted'): Promise<void> {
    await this.runtimeRegistry?.disposeConversation(conversationId, reason)
  }

  async getRuntimeSnapshot(key: PiRuntimeKey) {
    return this.getRuntimeRegistry().ensureSnapshot(key)
  }

  updateRuntimeComposer(mirror: PiComposerMirror): void {
    this.getRuntimeRegistry().updateComposer(mirror)
  }

  getRuntimeAutocomplete(key: PiRuntimeKey, lines: string[], cursorLine: number, cursorCol: number, force?: boolean) {
    return this.getRuntimeRegistry().getAutocomplete(key, lines, cursorLine, cursorCol, force)
  }

  applyRuntimeAutocomplete(key: PiRuntimeKey, input: { lines: string[]; cursorLine: number; cursorCol: number; item: { value: string; label: string; description?: string }; prefix: string }) {
    return this.getRuntimeRegistry().applyAutocomplete(key, input)
  }

  sendRuntimeTuiInput(key: PiRuntimeKey, surfaceId: string, data: string, revision?: number, clientId?: string) {
    return this.getRuntimeRegistry().sendTuiInput(key, surfaceId, data, revision, clientId)
  }

  resizeRuntimeTui(key: PiRuntimeKey, surfaceId: string, cols: number, rows: number, revision?: number, clientId?: string): boolean {
    return this.getRuntimeRegistry().resizeTui(key, surfaceId, cols, rows, revision, clientId)
  }

  closeRuntimeTui(key: PiRuntimeKey, surfaceId: string, clientId?: string): boolean {
    return this.getRuntimeRegistry().closeTui(key, surfaceId, clientId)
  }

  async recoverRuntimeJournals(): Promise<{ recovered: number }> {
    const pendingRuns = (await runJournalStore.listPending())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    const seenRunIds = new Set<string>()
    let recovered = 0
    for (const run of pendingRuns) {
      if (seenRunIds.has(run.runId)) {
        await runJournalStore.remove(run.conversationId, run.runId)
        continue
      }
      seenRunIds.add(run.runId)
      const userMessage = (run.finalData as any)?.userMessage
      const prompt = typeof userMessage?.content === 'string' ? userMessage.content : ''
      try {
        // A committed assistant in Pi JSONL is already canonical. Verify the
        // entry in the actual Session file instead of trusting a journal event
        // that may have been written just before a process crash.
        if (await this.hasCommittedAssistantEntry(run.sessionFile, run.commitState.assistantEntryIds)) {
          await runJournalStore.remove(run.conversationId, run.runId)
          recovered += 1
          continue
        }

        // Extension-only runs have no user prompt to reconstruct. Their partial
        // deltas are not promoted into canonical Pi JSONL.
        if (!prompt || !run.branchId) {
          await runJournalStore.remove(run.conversationId, run.runId)
          recovered += 1
          continue
        }

        const persisted = await this.persistFailedTurn({
          conversationId: run.conversationId,
          branchId: run.branchId,
          sessionFile: run.sessionFile,
          prompt,
          errorMessage: 'Generation interrupted by an API or Runtime Worker restart',
          initialLeafId: run.initialLeafId,
        })
        if (!persisted) {
          console.warn(`[PiService] Keeping Runtime journal for retry: ${run.runId}`)
          continue
        }
        await runJournalStore.remove(run.conversationId, run.runId)
        recovered += 1
      } catch (err) {
        console.warn('[PiService] Runtime journal recovery failed:', (err as Error).message)
      }
    }
    return { recovered }
  }

  async reload(reason = 'manual'): Promise<{ reloaded: boolean; reason: string }> {
    await this.initPi()

    if (!this.piModule) {
      return { reloaded: false, reason }
    }

    await this.refreshPiState()
    await this.runtimeRegistry?.reloadAll(reason)
    sseHub.emit({
      type: 'pi-config-changed',
      reason,
      at: new Date().toISOString(),
    })
    return { reloaded: true, reason }
  }

  async getConversationContextUsage(
    conversationId: string,
    branchId = 'main'
  ): Promise<{ tokens: number | null; contextWindow: number; percent: number | null; model?: string } | null> {
    try {
      const snapshot = await this.getRuntimeRegistry().ensureSnapshot({ conversationId, branchId })
      if (snapshot.contextUsage) return snapshot.contextUsage
    } catch (err) {
      console.warn('[PiService] Runtime context usage unavailable, using read-only fallback:', (err as Error).message)
    }

    await this.initPi()
    if (!this.piModule) return null
    await this.refreshPiState()

    const { createAgentSession, DefaultResourceLoader, SessionManager } = this.piModule
    const agentWorkspace = await ensureAgentWorkspace()
    const sessionDir = join(config.dataDir, '.pi', 'agent', 'sessions')

    const [conv, info] = await Promise.all([
      prisma.conversation.findUnique({ where: { id: conversationId }, select: { model: true } }),
      getPiSessionMetadata(conversationId, branchId),
    ])
    if (!conv) return null

    const modelId = conv.model || info?.model || undefined
    const model: any = await resolveModelRef(this.modelRuntime, modelId)

    const sessionFile = info?.sessionFile
    if (!sessionFile || !(await this.fileExists(sessionFile))) {
      const contextWindow = Number(model?.contextWindow || 0)
      return {
        tokens: 0,
        contextWindow,
        percent: contextWindow > 0 ? 0 : null,
        model: modelRefOf(model) || modelId,
      }
    }

    let session: any
    try {
      const resourceLoader = new DefaultResourceLoader({
        cwd: agentWorkspace.cwd,
        agentDir: agentWorkspace.agentDir,
        agentsFilesOverride: (base: { agentsFiles: Array<{ path: string; content: string }> }) => filterAgentContextFiles(base, agentWorkspace),
        systemPromptOverride: (baseSystemPrompt?: string) => baseSystemPrompt?.trim() || DEFAULT_CHAT_SYSTEM_PROMPT,
      })
      await resourceLoader.reload()

      const sessionManager = SessionManager.open(sessionFile, sessionDir, agentWorkspace.cwd)
      restoreSessionLeaf(sessionManager, info?.leafEntryId)
      const result = await createAgentSession({
        sessionManager,
        settingsManager: createSessionSettings(agentWorkspace.cwd, agentWorkspace.agentDir),
        modelRuntime: this.modelRuntime,
        ...(model ? { model } : {}),
        resourceLoader,
        customTools: this.createWorkspaceToolOverrides(agentWorkspace.cwd),
      })
      session = result.session

      const usage = session.getContextUsage?.()
      const contextWindow = Number(usage?.contextWindow ?? session.model?.contextWindow ?? model?.contextWindow ?? 0)
      const tokens = usage?.tokens ?? 0
      return {
        tokens,
        contextWindow,
        percent: usage?.percent ?? (contextWindow > 0 && tokens !== null ? (tokens / contextWindow) * 100 : null),
        model: modelRefOf(session.model) || modelRefOf(model) || modelId,
      }
    } catch (err) {
      console.warn('[PiService] getConversationContextUsage failed:', err)
      return null
    } finally {
      await session?.dispose?.()
    }
  }

  /**
   * Initialize a lightweight Pi session for extension loading.
   * This is used at startup to trigger extension loading (e.g., WeChat auto-reconnect).
   * The session is kept alive in memory so extensions can maintain connections.
   */
  async initForExtensions(): Promise<void> {
    await this.initPi()
    if (!this.piModule) {
      console.warn('[PiService] Pi SDK not available, cannot init for extensions')
      return
    }
    if (this._extensionSession) return
    await this.refreshPiState()

    const { createAgentSession, DefaultResourceLoader, SessionManager } = this.piModule
    const agentWorkspace = await ensureAgentWorkspace()

    let resourceLoader: any
    try {
      resourceLoader = new DefaultResourceLoader({
        cwd: agentWorkspace.cwd,
        agentDir: agentWorkspace.agentDir,
        agentsFilesOverride: (base: { agentsFiles: Array<{ path: string; content: string }> }) => filterAgentContextFiles(base, agentWorkspace),
        systemPromptOverride: () => DEFAULT_CHAT_SYSTEM_PROMPT,
      })
      await resourceLoader.reload()
    } catch (err) {
      console.warn('[PiService] ResourceLoader error for extension init:', err)
      return
    }

    const sessionManager = SessionManager.inMemory(agentWorkspace.cwd)

    try {
      const { session } = await createAgentSession({
        sessionManager,
        settingsManager: createSessionSettings(agentWorkspace.cwd, agentWorkspace.agentDir),
        modelRuntime: this.modelRuntime,
        resourceLoader,
        customTools: this.createWorkspaceToolOverrides(agentWorkspace.cwd),
      })

      // Keep session alive so extensions can maintain connections
      this._extensionSession = session
      console.log('[PiService] Extension session initialized', !!this._extensionSession)
    } catch (err) {
      console.warn('[PiService] Extension session creation failed:', err)
    }
  }

  // Reference to keep-alive session for extensions
  private _extensionSession: any = null

  async reloadExtensions(reason = 'manual'): Promise<{ reloaded: boolean; reason: string }> {
    await this.initPi()
    if (!this.piModule) return { reloaded: false, reason }

    if (this._extensionSession?.reload) {
      try {
        await this._extensionSession.reload()
      } catch (err) {
        console.warn('[PiService] Extension reload failed, recreating session:', err)
        await this._extensionSession?.dispose?.().catch(() => {})
        this._extensionSession = null
        await this.refreshPiState()
        await this.initForExtensions()
        if (!this._extensionSession) throw new Error('Extension session recreation failed')
      }
    }

    await this.runtimeRegistry?.reloadAll(`extensions:${reason}`)
    sseHub.emit({
      type: 'pi-config-changed',
      reason: `extensions:${reason}`,
      at: new Date().toISOString(),
    })
    return { reloaded: true, reason }
  }

  /**
   * Build YARC tools with direct service access (no HTTP, no auth bypass).
   * Tools call the same services used by the authenticated API routes.
   *
   * New unified tool system:
   * 1. yarc_search_papers - Search local/IEEE/Semantic Scholar
   * 2. yarc_categories - Manage categories (list/create/update/delete)
   * 3. yarc_papers - Manage papers (list/save/classify/update/delete), including PDF imports from base64/URL/local path
   * 4. yarc_system - Inspect backend status and enqueue maintenance jobs
   * 5. yarc_notes - Manage notes (list/create/update/delete/sync)
   */
  private async createYarcTools(interactionContext?: {
    conversationId?: string
    branchId?: string
    streamMessageId?: string
    cwd?: string
    emit?: (event: ChatEvent) => void
  }) {
    if (!this.piModule) return []

    const { defineTool } = this.piModule
    const { Type } = await import('typebox')
    const { yarc_search_papers, yarc_categories, yarc_papers, yarc_notes } = createYarcLibraryTools(interactionContext?.cwd)

    const askQuestionOptionSchema = Type.Object({
      label: Type.String(),
      description: Type.String(),
      preview: Type.Optional(Type.String()),
    })

    const askUserQuestionSchema = Type.Object({
      questions: Type.Array(Type.Object({
        question: Type.String(),
        header: Type.String(),
        options: Type.Array(askQuestionOptionSchema, { minItems: 2, maxItems: 4 }),
        multiSelect: Type.Optional(Type.Boolean()),
      }), { minItems: 1, maxItems: 4 }),
    })

    const validateAskUserQuestionParams = (params: any): { ok: true; questions: any[] } | { ok: false; message: string } => {
      const questions = params?.questions
      if (!Array.isArray(questions) || questions.length < 1 || questions.length > 4) {
        return { ok: false, message: 'questions must contain 1-4 questions' }
      }

      const reservedLabels = new Set(['other', 'type something.', 'chat about this'])
      for (const [questionIndex, question] of questions.entries()) {
        if (!question || typeof question !== 'object') return { ok: false, message: `question ${questionIndex + 1} must be an object` }
        if (typeof question.question !== 'string' || !question.question.trim()) return { ok: false, message: `question ${questionIndex + 1} question is required` }
        if (typeof question.header !== 'string' || !question.header.trim()) return { ok: false, message: `question ${questionIndex + 1} header is required` }
        if (question.header.length > 16) return { ok: false, message: `question ${questionIndex + 1} header must be at most 16 characters` }
        if (!Array.isArray(question.options) || question.options.length < 2 || question.options.length > 4) return { ok: false, message: `question ${questionIndex + 1} options must contain 2-4 items` }
        const labels = new Set<string>()
        for (const [optionIndex, option] of question.options.entries()) {
          if (!option || typeof option !== 'object') return { ok: false, message: `question ${questionIndex + 1} option ${optionIndex + 1} must be an object` }
          if (typeof option.label !== 'string' || !option.label.trim()) return { ok: false, message: `question ${questionIndex + 1} option ${optionIndex + 1} label is required` }
          if (option.label.length > 60) return { ok: false, message: `question ${questionIndex + 1} option ${optionIndex + 1} label must be at most 60 characters` }
          const normalizedLabel = option.label.trim().toLowerCase()
          if (reservedLabels.has(normalizedLabel)) return { ok: false, message: `question ${questionIndex + 1} option label "${option.label}" is reserved` }
          if (labels.has(normalizedLabel)) return { ok: false, message: `question ${questionIndex + 1} contains duplicate option label "${option.label}"` }
          labels.add(normalizedLabel)
          if (typeof option.description !== 'string') return { ok: false, message: `question ${questionIndex + 1} option ${optionIndex + 1} description is required` }
          if (option.preview !== undefined && typeof option.preview !== 'string') return { ok: false, message: `question ${questionIndex + 1} option ${optionIndex + 1} preview must be a string` }
          if (question.multiSelect && option.preview) return { ok: false, message: `question ${questionIndex + 1} cannot use preview with multiSelect` }
        }
      }
      return { ok: true, questions }
    }

    const normalizeQuestionnaireResponse = (response: AgentInteractionResponse, questions: any[]) => {
      const value = response.value as any
      const rawAnswers = Array.isArray(value?.answers) ? value.answers : []
      const answers = questions.map((question, questionIndex) => {
        const raw = rawAnswers.find((item: any) => item?.questionIndex === questionIndex) || rawAnswers[questionIndex]
        if (response.action === 'cancel') {
          return { questionIndex, question: question.question, kind: 'custom' as const, answer: null }
        }
        if (response.action === 'chat') {
          return { questionIndex, question: question.question, kind: 'chat' as const, answer: null }
        }
        if (raw?.kind === 'multi' || Array.isArray(raw?.selected)) {
          const selected = Array.isArray(raw?.selected) ? raw.selected.map(String) : []
          return { questionIndex, question: question.question, kind: 'multi' as const, answer: selected.join(', ') || null, selected }
        }
        if (raw?.kind === 'custom') {
          return { questionIndex, question: question.question, kind: 'custom' as const, answer: raw?.answer ? String(raw.answer) : null }
        }
        const answer = raw?.answer !== undefined && raw?.answer !== null ? String(raw.answer) : null
        const option = answer ? question.options.find((item: any) => item.label === answer) : undefined
        return { questionIndex, question: question.question, kind: 'option' as const, answer, preview: option?.preview }
      })

      return {
        answers,
        cancelled: response.action === 'cancel',
        ...(response.action === 'chat' ? { chat: true } : {}),
        ...(value?.reason ? { reason: String(value.reason) } : {}),
      }
    }

    const formatQuestionnaireText = (details: ReturnType<typeof normalizeQuestionnaireResponse>) => {
      if (details.cancelled) return `User cancelled the questionnaire${details.reason ? ` (${details.reason})` : ''}.`
      if (details.chat) return 'User chose to chat about the questionnaire before answering.'
      const lines = ['User answered the questionnaire:']
      for (const answer of details.answers as any[]) {
        const value = answer.selected?.length ? answer.selected.join(', ') : answer.answer
        lines.push(`${answer.questionIndex + 1}. ${answer.question}: ${value || '(no answer)'}`)
      }
      return lines.join('\n')
    }

    const limitTargets = (ids: string[], limit: unknown) => {
      const parsedLimit = Number(limit)
      if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) return ids
      return ids.slice(0, parsedLimit)
    }

    const buildSystemStatus = async () => {
      const [paperOverviewRows, taskStatusRows, chunkRows, parseStatuses, embeddingStatuses, summaryStatuses] = await Promise.all([
        prisma.$queryRaw<Array<{
          total: number
          parseCompleted: number
          parsePending: number
          parseProcessing: number
          parseFailed: number
          embeddingCompleted: number
          embeddingPending: number
          embeddingProcessing: number
          embeddingFailed: number
          summaryCompleted: number
          summaryPending: number
          summaryProcessing: number
          summaryFailed: number
          missingSummary: number
        }>>`
          SELECT
            COUNT(*)::int AS "total",
            COUNT(*) FILTER (WHERE parse_status = 'completed')::int AS "parseCompleted",
            COUNT(*) FILTER (WHERE parse_status = 'pending')::int AS "parsePending",
            COUNT(*) FILTER (WHERE parse_status = 'processing')::int AS "parseProcessing",
            COUNT(*) FILTER (WHERE parse_status = 'failed')::int AS "parseFailed",
            COUNT(*) FILTER (WHERE embedding_status = 'completed')::int AS "embeddingCompleted",
            COUNT(*) FILTER (WHERE embedding_status = 'pending')::int AS "embeddingPending",
            COUNT(*) FILTER (WHERE embedding_status = 'processing')::int AS "embeddingProcessing",
            COUNT(*) FILTER (WHERE embedding_status = 'failed')::int AS "embeddingFailed",
            COUNT(*) FILTER (WHERE summary_status = 'completed')::int AS "summaryCompleted",
            COUNT(*) FILTER (WHERE summary_status = 'pending')::int AS "summaryPending",
            COUNT(*) FILTER (WHERE summary_status = 'processing')::int AS "summaryProcessing",
            COUNT(*) FILTER (WHERE summary_status = 'failed')::int AS "summaryFailed",
            COUNT(*) FILTER (WHERE summary IS NULL OR btrim(summary) = '')::int AS "missingSummary"
          FROM papers
        `,
        prisma.task.groupBy({ by: ['type', 'status'], _count: { _all: true } }),
        prisma.$queryRaw<Array<{
          totalChunks: number
          chunksWithEmbedding: number
          papersWithChunks: number
          avgChunksPerPaper: number
          avgChunkChars: number
          maxChunkChars: number
        }>>`
          SELECT
            COUNT(*)::int AS "totalChunks",
            COUNT(*) FILTER (WHERE embedding IS NOT NULL)::int AS "chunksWithEmbedding",
            COUNT(DISTINCT paper_id)::int AS "papersWithChunks",
            CASE WHEN COUNT(DISTINCT paper_id) = 0 THEN 0 ELSE (COUNT(*)::float8 / COUNT(DISTINCT paper_id)) END AS "avgChunksPerPaper",
            COALESCE(AVG(length(content)), 0)::float8 AS "avgChunkChars",
            COALESCE(MAX(length(content)), 0)::int AS "maxChunkChars"
          FROM paper_chunks
        `,
        prisma.paper.groupBy({ by: ['parseStatus'], _count: { _all: true } }),
        prisma.paper.groupBy({ by: ['embeddingStatus'], _count: { _all: true } }),
        prisma.paper.groupBy({ by: ['summaryStatus'], _count: { _all: true } }),
      ])

      const artifactRows = await prisma.paper.findMany({
        where: { parseStatus: 'completed' },
        select: { id: true, parseResult: true },
      })
      let mineruResultJson = 0
      let mineruContentListV2 = 0
      let mineruImages = 0
      for (const paper of artifactRows) {
        const resultPath = (paper.parseResult as any)?.metadata?.mineru?.resultPath || join(config.papersDir, paper.id, 'mineru', 'result.json')
        if (await this.fileExists(resultPath)) mineruResultJson++
        const artifactDir = join(config.papersDir, paper.id, 'mineru', 'artifacts')
        if (
          await this.fileExists(join(artifactDir, 'paper_content_list_v2.json')) ||
          await this.fileExists(join(artifactDir, 'pdf_content_list_v2.json'))
        ) mineruContentListV2++
        if (await this.fileExists(join(artifactDir, 'images'))) mineruImages++
      }

      const overview = paperOverviewRows[0] || {
        total: 0,
        parseCompleted: 0,
        parsePending: 0,
        parseProcessing: 0,
        parseFailed: 0,
        embeddingCompleted: 0,
        embeddingPending: 0,
        embeddingProcessing: 0,
        embeddingFailed: 0,
        summaryCompleted: 0,
        summaryPending: 0,
        summaryProcessing: 0,
        summaryFailed: 0,
        missingSummary: 0,
      }
      const chunks = chunkRows[0] || { totalChunks: 0, chunksWithEmbedding: 0, papersWithChunks: 0, avgChunksPerPaper: 0, avgChunkChars: 0, maxChunkChars: 0 }
      const taskQueue = taskStatusRows.map((row) => ({ type: row.type, status: row.status, count: row._count._all }))
      const queueStats = jobQueue.getStats()
      return {
        papers: overview,
        parseStatuses: Object.fromEntries(parseStatuses.map((row) => [row.parseStatus || 'null', row._count._all])),
        embeddingStatuses: Object.fromEntries(embeddingStatuses.map((row) => [row.embeddingStatus || 'null', row._count._all])),
        summaryStatuses: Object.fromEntries(summaryStatuses.map((row) => [row.summaryStatus || 'null', row._count._all])),
        chunks,
        mineruArtifacts: {
          completedPapers: artifactRows.length,
          resultJson: mineruResultJson,
          contentListV2: mineruContentListV2,
          imagesDir: mineruImages,
        },
        tasks: taskQueue,
        inMemoryQueue: queueStats,
      }
    }

    const selectMaintenanceTargets = async (action: string, scope: string, paperIds?: string[]) => {
      if (scope === 'paperIds') return [...new Set((paperIds || []).filter(Boolean))]
      if (action === 'embeddings') {
        const rows = scope === 'all'
          ? await prisma.$queryRaw<Array<{ id: string }>>`
              SELECT id::text AS id FROM papers WHERE parse_status = 'completed' ORDER BY updated_at DESC
            `
          : await prisma.$queryRaw<Array<{ id: string }>>`
              SELECT p.id::text AS id
              FROM papers p
              LEFT JOIN paper_chunks pc ON pc.paper_id = p.id
              WHERE p.parse_status = 'completed'
              GROUP BY p.id
              HAVING COUNT(pc.id) = 0 OR p.embedding_status IS DISTINCT FROM 'completed'
              ORDER BY p.updated_at DESC
            `
        return rows.map((row) => row.id)
      }
      if (action === 'summaries') {
        const rows = scope === 'all'
          ? await prisma.$queryRaw<Array<{ id: string }>>`
              SELECT id::text AS id FROM papers WHERE parse_status = 'completed' ORDER BY updated_at DESC
            `
          : await prisma.$queryRaw<Array<{ id: string }>>`
              WITH note_flags AS (
                SELECT paper_id, BOOL_OR(kind = 'summary') AS has_summary_note
                FROM notes
                GROUP BY paper_id
              )
              SELECT p.id::text AS id
              FROM papers p
              LEFT JOIN note_flags n ON n.paper_id = p.id
              WHERE p.parse_status = 'completed'
                AND (p.summary IS NULL OR btrim(p.summary) = '')
                AND NOT COALESCE(n.has_summary_note, false)
              ORDER BY p.updated_at DESC
            `
        return rows.map((row) => row.id)
      }
      if (action === 'mineru') {
        const rows = scope === 'all'
          ? await prisma.$queryRaw<Array<{ id: string }>>`
              SELECT id::text AS id FROM papers WHERE file_path IS NOT NULL AND file_path <> '' ORDER BY updated_at DESC
            `
          : await prisma.$queryRaw<Array<{ id: string }>>`
              SELECT id::text AS id
              FROM papers
              WHERE file_path IS NOT NULL AND file_path <> ''
                AND (
                  parse_status IS DISTINCT FROM 'completed'
                  OR parse_result IS NULL
                  OR (parse_result->'metadata'->'mineru') IS NULL
                  OR (parse_result->'metadata'->'mineru'->>'source') IS DISTINCT FROM 'mineru'
                  OR (metadata->'mineru'->>'source') IS DISTINCT FROM 'mineru'
                )
              ORDER BY updated_at DESC
            `
        return rows.map((row) => row.id)
      }
      return []
    }

    const enqueueMaintenance = async (action: string, ids: string[], dryRun: boolean) => {
      const errors: Array<{ id: string; message: string }> = []
      if (dryRun) return { enqueued: 0, errors }
      for (const id of ids) {
        try {
          if (action === 'embeddings') {
            await paperService.updateStatus(id, 'embeddingStatus', { embeddingStatus: 'pending', embeddingProgress: 0 })
            jobQueue.add('generate_embedding', id)
          } else if (action === 'summaries') {
            await paperService.summarize(id)
          } else if (action === 'mineru') {
            await paperService.reparse(id)
          } else {
            throw new Error(`Unknown maintenance action: ${action}`)
          }
        } catch (err) {
          errors.push({ id, message: (err as Error).message })
        }
      }
      return { enqueued: ids.length - errors.length, errors }
    }

    return [
      // ============================================================================
      // Tool 0: ask_user_question (YARC Web-native questionnaire)
      // ============================================================================
      defineTool({
        name: 'ask_user_question',
        label: 'Ask User Question',
        description: 'Ask the user one or more structured questions in the YARC web UI. Use this when you need the user to choose among options, provide custom input, or decide how to proceed.',
        parameters: askUserQuestionSchema,
        async execute(toolCallId: string, params: any, signal?: AbortSignal) {
          const validation = validateAskUserQuestionParams(params)
          if (!validation.ok) {
            return {
              content: [{ type: 'text' as const, text: `ask_user_question validation failed: ${validation.message}` }],
              isError: true,
              details: { answers: [], cancelled: true, error: validation.message },
            }
          }

          if (!interactionContext?.conversationId || !interactionContext.streamMessageId || !interactionContext.emit) {
            const error = 'ask_user_question is unavailable outside an active YARC chat stream'
            return { content: [{ type: 'text' as const, text: error }], isError: true, details: { answers: [], cancelled: true, error } }
          }

          const cancelInteraction = () => {
            if (interactionContext?.streamMessageId) agentInteractionRegistry.cancelByStream(interactionContext.streamMessageId, 'tool_aborted')
          }
          signal?.addEventListener('abort', cancelInteraction, { once: true })
          try {
            const response = await agentInteractionRegistry.create({
              conversationId: interactionContext.conversationId,
              branchId: interactionContext.branchId || 'main',
              streamMessageId: interactionContext.streamMessageId,
              kind: 'questionnaire',
              title: 'Agent 需要确认一些问题',
              message: '请选择或输入答案，提交后 Agent 会继续执行。',
              payload: { toolCallId, questions: validation.questions },
              emitRequest: interactionContext.emit,
              emitResolved: interactionContext.emit,
            })
            const details = normalizeQuestionnaireResponse(response, validation.questions)
            return { content: [{ type: 'text' as const, text: formatQuestionnaireText(details) }], details }
          } catch (err) {
            const error = (err as Error).message || 'ask_user_question failed'
            return { content: [{ type: 'text' as const, text: error }], isError: true, details: { answers: [], cancelled: true, error } }
          } finally {
            signal?.removeEventListener('abort', cancelInteraction)
          }
        },
      }),

      // ============================================================================
      // Tool 1: yarc_search_papers
      // ============================================================================
      defineTool(yarc_search_papers),

      // ============================================================================
      // NEW Tool 2: yarc_categories (unified category management)
      // ============================================================================
      defineTool(yarc_categories),

      // ============================================================================
      // NEW Tool 3: yarc_papers (unified paper management)
      // ============================================================================
      defineTool(yarc_papers),

      // ============================================================================
      // Tool: yarc_system (backend status and maintenance)
      // ============================================================================
      defineTool({
        name: 'yarc_system',
        label: 'YARC System',
        description: 'Inspect YARC backend status and enqueue maintenance jobs. Use action="status" to read paper, queue, MinerU, vector, and summary status. Use action="maintenance" with maintenanceAction="mineru", "embeddings", or "summaries"; scope defaults to needed, while all or explicit paperIds target broader sets. Use dryRun=true before broad maintenance to inspect matched targets without enqueueing jobs.',
        parameters: Type.Object({
          action: Type.Union([Type.Literal('status'), Type.Literal('maintenance')], { description: 'status reads backend status; maintenance enqueues maintenance jobs' }),
          maintenanceAction: Type.Optional(Type.Union([
            Type.Literal('embeddings'),
            Type.Literal('mineru'),
            Type.Literal('summaries'),
          ], { description: 'Maintenance action: embeddings, mineru, or summaries' })),
          scope: Type.Optional(Type.Union([
            Type.Literal('needed'),
            Type.Literal('all'),
            Type.Literal('paperIds'),
          ], { description: 'Target scope for maintenance. needed is default; all must be explicit; paperIds uses paperIds.' })),
          paperIds: Type.Optional(Type.Array(Type.String(), { description: 'Explicit paper IDs when scope="paperIds"' })),
          limit: Type.Optional(Type.Number({ description: 'Optional maximum number of matched targets to enqueue' })),
          dryRun: Type.Optional(Type.Boolean({ description: 'If true, only reports matched targets without enqueueing jobs' })),
        }),
        async execute(_toolCallId: string, params: any) {
          try {
            const action = params?.action
            if (action === 'status') {
              const status = await buildSystemStatus()
              const paper = status.papers
              const chunks = status.chunks
              const parsePending = Number(status.parseStatuses.pending || 0)
              const parseProcessing = Number(status.parseStatuses.processing || 0)
              const embeddingPending = Number(status.embeddingStatuses.pending || 0)
              const embeddingProcessing = Number(status.embeddingStatuses.processing || 0)
              const lines = [
                `YARC backend status: ${paper.total} papers`,
                `Parse: completed=${paper.parseCompleted}, pending=${paper.parsePending}, processing=${paper.parseProcessing}, failed=${paper.parseFailed}`,
                `Embedding: completed=${paper.embeddingCompleted}, pending=${paper.embeddingPending}, processing=${paper.embeddingProcessing}, failed=${paper.embeddingFailed}`,
                `Summary: completed=${paper.summaryCompleted}, pending=${paper.summaryPending}, processing=${paper.summaryProcessing}, failed=${paper.summaryFailed}, missing=${paper.missingSummary}`,
                `Chunks: total=${chunks.totalChunks}, papersWithChunks=${chunks.papersWithChunks}, avgChunksPerPaper=${Number(chunks.avgChunksPerPaper).toFixed(1)}, avgChunkChars=${Number(chunks.avgChunkChars).toFixed(0)}`,
                `MinerU artifacts: completedPapers=${status.mineruArtifacts.completedPapers}, contentListV2=${status.mineruArtifacts.contentListV2}, imagesDir=${status.mineruArtifacts.imagesDir}`,
                `In-memory queue: pending=${status.inMemoryQueue.pending}, running=${status.inMemoryQueue.running}`,
              ]
              if (parsePending || parseProcessing || embeddingPending || embeddingProcessing) {
                lines.push(`Active backlog: parse=${parseProcessing} running/${parsePending} pending, embedding=${embeddingProcessing} running/${embeddingPending} pending`)
              }
              return { content: [{ type: 'text' as const, text: lines.join('\n') }], details: status }
            }

            if (action === 'maintenance') {
              const maintenanceAction = params?.maintenanceAction
              if (!['embeddings', 'mineru', 'summaries'].includes(maintenanceAction)) {
                return { content: [{ type: 'text' as const, text: 'maintenanceAction must be embeddings, mineru, or summaries' }], isError: true, details: {} }
              }
              const scope = params?.scope === 'all' || params?.scope === 'paperIds' ? params.scope : 'needed'
              if (scope === 'paperIds' && (!Array.isArray(params.paperIds) || params.paperIds.length === 0)) {
                return { content: [{ type: 'text' as const, text: 'paperIds are required when scope="paperIds"' }], isError: true, details: {} }
              }
              const matchedIds = await selectMaintenanceTargets(maintenanceAction, scope, params.paperIds)
              const ids = limitTargets(matchedIds, params?.limit)
              const dryRun = params?.dryRun === true
              const result = await enqueueMaintenance(maintenanceAction, ids, dryRun)
              const text = dryRun
                ? `Dry run: ${maintenanceAction} matched ${matchedIds.length} paper(s), limited to ${ids.length}. No jobs enqueued.`
                : `Enqueued ${result.enqueued}/${ids.length} ${maintenanceAction} maintenance job(s) (matched ${matchedIds.length}).${result.errors.length ? ` Errors: ${result.errors.length}` : ''}`
              return {
                content: [{ type: 'text' as const, text }],
                details: {
                  action: maintenanceAction,
                  scope,
                  dryRun,
                  matched: matchedIds.length,
                  limitedTo: ids.length,
                  enqueued: result.enqueued,
                  targetIds: ids,
                  errors: result.errors,
                },
                ...(result.errors.length ? { isError: result.enqueued === 0 } : {}),
              }
            }

            return { content: [{ type: 'text' as const, text: 'Invalid action; use status or maintenance' }], isError: true, details: {} }
          } catch (err) {
            return { content: [{ type: 'text' as const, text: `yarc_system failed: ${(err as Error).message}` }], isError: true, details: {} }
          }
        },
      }),

      // ============================================================================
      // NEW Tool 5: yarc_notes (unified note management)
      // ============================================================================
      defineTool(yarc_notes),

    ]
  }

  private createWebUIContext(input: {
    conversationId?: string
    branchId?: string
    streamMessageId?: string
    emit: (event: ChatEvent) => void
  }): any {
    const unavailable = async <T>(fallback: T): Promise<T> => fallback
    const emitNotification = (message: string, notifyType: 'info' | 'warning' | 'error' = 'info') => {
      if (!input.conversationId || !input.streamMessageId) return
      input.emit({
        type: 'agent_interaction_request',
        requestId: randomUUID(),
        conversationId: input.conversationId,
        branchId: input.branchId || 'main',
        streamMessageId: input.streamMessageId,
        kind: 'notification',
        title: notifyType === 'error' ? 'Agent 错误' : notifyType === 'warning' ? 'Agent 提醒' : 'Agent 通知',
        message,
        payload: { message, notifyType },
        createdAt: new Date().toISOString(),
      })
    }

    const requestDialog = async (
      kind: 'confirm' | 'select' | 'input',
      payload: Record<string, unknown>,
      timeoutMs?: number
    ): Promise<AgentInteractionResponse | null> => {
      if (!input.conversationId || !input.streamMessageId) return null
      return agentInteractionRegistry.create({
        conversationId: input.conversationId,
        branchId: input.branchId || 'main',
        streamMessageId: input.streamMessageId,
        kind,
        title: typeof payload.title === 'string' ? payload.title : undefined,
        message: typeof payload.message === 'string' ? payload.message : undefined,
        payload,
        timeoutMs,
        emitRequest: input.emit,
        emitResolved: input.emit,
      })
    }

    return {
      select: async (title: string, options: string[], opts?: { timeout?: number }) => {
        const response = await requestDialog('select', {
          title,
          options: options.map((value) => ({ value, label: value })),
          multi: false,
        }, opts?.timeout)
        if (!response || response.action !== 'submit') return undefined
        const value = response.value as any
        return typeof value === 'string' ? value : typeof value?.value === 'string' ? value.value : undefined
      },
      confirm: async (title: string, message: string, opts?: { timeout?: number }) => {
        const response = await requestDialog('confirm', { title, message }, opts?.timeout)
        if (!response || response.action !== 'submit') return false
        const value = response.value as any
        return typeof value === 'boolean' ? value : !!value?.confirmed
      },
      input: async (title: string, placeholder?: string, opts?: { timeout?: number }) => {
        const response = await requestDialog('input', { title, placeholder, multiline: false }, opts?.timeout)
        if (!response || response.action !== 'submit') return undefined
        const value = response.value as any
        return typeof value === 'string' ? value : typeof value?.value === 'string' ? value.value : undefined
      },
      editor: async (title: string, prefill?: string) => {
        const response = await requestDialog('input', { title, multiline: true, defaultValue: prefill || '' })
        if (!response || response.action !== 'submit') return undefined
        const value = response.value as any
        return typeof value === 'string' ? value : typeof value?.value === 'string' ? value.value : undefined
      },
      notify: emitNotification,
      onTerminalInput: () => () => {},
      setStatus: (key: string, text: string | undefined) => {
        input.emit({ type: 'agent_ui_status', key, text, conversationId: input.conversationId || '', branchId: 'main', streamMessageId: input.streamMessageId })
      },
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
      setWidget: (key: string, lines?: string[], placement?: 'above' | 'below') => {
        input.emit({ type: 'agent_ui_widget', key, lines: lines || [], placement: placement === 'below' ? 'belowEditor' : 'aboveEditor', conversationId: input.conversationId || '', branchId: 'main' })
      },
      setFooter: (text?: string) => {
        input.emit({ type: 'agent_ui_footer', text, conversationId: input.conversationId || '', branchId: 'main' })
      },
      setHeader: (lines?: string[]) => {
        input.emit({ type: 'agent_ui_header', lines, conversationId: input.conversationId || '', branchId: 'main' })
      },
      setTitle: (title: string) => {
        input.emit({ type: 'agent_ui_title', title, conversationId: input.conversationId || '', branchId: 'main' })
      },
      custom: async () => undefined,
      pasteToEditor: (text: string) => {
        input.emit({ type: 'agent_ui_editor_paste', text, revision: 0, selectionStart: text.length, selectionEnd: text.length, conversationId: input.conversationId || '', branchId: input.branchId || 'main' })
      },
      setEditorText: (text: string) => {
        input.emit({ type: 'agent_ui_editor_set_text', text, revision: 0, conversationId: input.conversationId || '', branchId: 'main' })
      },
      getEditorText: () => '',
      addAutocompleteProvider: () => {},
      setEditorComponent: () => {},
      getEditorComponent: () => undefined,
      get theme() { return undefined },
      getAllThemes: () => [],
      getTheme: () => undefined,
      setTheme: (themeName: string) => {
        input.emit({ type: 'agent_ui_theme_request', theme: themeName, conversationId: input.conversationId || '', branchId: 'main' })
        return { success: true }
      },
      getToolsExpanded: () => false,
      setToolsExpanded: (expanded: boolean) => {
        input.emit({ type: 'agent_ui_tools_expanded', expanded, conversationId: input.conversationId || '', branchId: 'main' })
      },
      getWorkingMessage: () => undefined,
      getWorkingVisible: () => false,
      waitForInput: () => unavailable(undefined),
    }
  }

  async answerSideQuestion(options: {
    conversationId: string
    branchId?: string
    model?: string
    reasoningEffort?: string
    thinkingEnabled?: boolean
    question: string
    abortSignal?: AbortSignal
    onEvent?: (event: ChatEvent) => void
  }): Promise<{ answer: string; thinking?: string; events: ChatEvent[] }> {
    await this.initPi()
    if (!this.piModule) {
      return { answer: 'Pi SDK 不可用。', thinking: undefined, events: [] }
    }
    await this.refreshPiState()

    const { createAgentSession, DefaultResourceLoader, SessionManager } = this.piModule
    const agentWorkspace = await ensureAgentWorkspace()

    // Resolve model
    const model: any = await resolveModelRef(this.modelRuntime, options.model)

    // Build resource loader
    let resourceLoader: any
    try {
      resourceLoader = new DefaultResourceLoader({
        cwd: agentWorkspace.cwd,
        agentDir: agentWorkspace.agentDir,
        agentsFilesOverride: (base: { agentsFiles: Array<{ path: string; content: string }> }) => filterAgentContextFiles(base, agentWorkspace),
        systemPromptOverride: () => DEFAULT_CHAT_SYSTEM_PROMPT,
      })
      await resourceLoader.reload()
    } catch (err) {
      console.warn('[PiService] ResourceLoader error for side question:', err)
      return { answer: 'ResourceLoader 初始化失败。', thinking: undefined, events: [] }
    }

    // Copy the active, compaction-aware context into an in-memory Session.
    // A second AgentSession must never append side-question messages to the
    // long-lived Runtime Worker's canonical JSONL file.
    const sourceSessionManager = await this.resolveSessionManager(
      options.conversationId,
      options.branchId,
      agentWorkspace.cwd
    )
    const sessionManager = SessionManager.inMemory(agentWorkspace.cwd)
    for (const message of sourceSessionManager.buildSessionContext?.().messages || []) {
      sessionManager.appendMessage(message)
    }

    let session: any
    try {
      const result = await createAgentSession({
        sessionManager,
        settingsManager: createSessionSettings(agentWorkspace.cwd, agentWorkspace.agentDir),
        modelRuntime: this.modelRuntime,
        ...(model ? { model: this.modelForSession(model) } : {}),
        resourceLoader,
        customTools: this.createWorkspaceToolOverrides(agentWorkspace.cwd),
      })
      session = result.session
    } catch (err) {
      console.warn('[PiService] Side question session creation failed:', err)
      return { answer: 'Session 创建失败。', thinking: undefined, events: [] }
    }

    session.setThinkingLevel(resolveSessionThinkingLevel(options))

    const sidePrompt = [
      'You are answering a side question (not part of the main conversation).',
      'Use your conversation history and tool context to answer. Do not modify the main conversation state.',
      'Answer directly and concisely unless the user asks for detail.',
      '',
      `Side question: ${options.question}`,
    ].join('\n')

    const events: ChatEvent[] = []
    let answer = ''
    let thinking = ''
    let releaseLlama: (() => void) | null = null
    try {
      releaseLlama = (await llamaCppServiceManager.acquire()).release
      const queue: ChatEvent[] = []
      let resolve: (() => void) | null = null

      const push = (event: ChatEvent) => {
        queue.push(event)
        if (resolve) { resolve(); resolve = null }
      }

      const unsubscribe = session.subscribe((event: any) => {
        if (event.type === 'message_update') {
          const update = event.assistantMessageEvent
          if (update?.type === 'text_delta' && update.delta) push({ type: 'text', content: String(update.delta) })
          else if (update?.type === 'thinking_delta' && update.delta) push({ type: 'thinking', content: String(update.delta) })
          else if (update?.type === 'error') push({ type: 'error', message: update.error?.errorMessage || 'Pi error' })
        } else if (event.type === 'agent_end') {
          push({ type: 'done' })
        }
      })

      const promptPromise = session.prompt(sidePrompt).catch((err: Error) => {
        push({ type: 'error', message: err.message })
        push({ type: 'done' })
      })

      while (true) {
        if (options.abortSignal?.aborted) { session.abort(); break }
        if (queue.length === 0) await new Promise<void>(r => { resolve = r })
        while (queue.length > 0) {
          const evt = queue.shift()!
          if (evt.type === 'text') answer += evt.content
          if (evt.type === 'thinking') thinking += evt.content
          events.push(evt)
          options.onEvent?.(evt)
          if (evt.type === 'done') { unsubscribe(); await promptPromise; return { answer: answer.trim() || 'Pi 没有返回内容。', thinking: thinking || undefined, events } }
        }
      }

      unsubscribe()
      await promptPromise
    } catch (err) {
      console.warn('[PiService] Side question error:', err)
    } finally {
      releaseLlama?.()
      // Do NOT save session info — side questions are ephemeral.
      await session.dispose()
    }

    return { answer: answer.trim() || 'Pi 没有返回内容。', thinking: thinking || undefined, events }
  }

  async *compactEvents(options: {
    conversationId?: string
    branchId?: string
    assistantMessageId?: string
    model?: string
    reasoningEffort?: string
    thinkingEnabled?: boolean
    customInstructions?: string
    _cancelled?: string
  }): AsyncGenerator<ChatEvent> {
    if (options.conversationId && options.branchId && options.assistantMessageId) {
      const key = { conversationId: options.conversationId, branchId: options.branchId }
      let unregisterAbortHandler: (() => void) | null = null
      if (options._cancelled) {
        unregisterAbortHandler = chatStreamControl.registerAbortHandler(options._cancelled, () => {
          void this.getRuntimeRegistry().abort(key, options.assistantMessageId!)
        })
      }
      try {
        yield* this.getRuntimeRegistry().compact({
          key,
          runId: options.assistantMessageId,
          assistantMessageId: options.assistantMessageId,
          customInstructions: options.customInstructions,
          model: options.model,
          thinkingLevel: options.reasoningEffort,
          thinkingEnabled: options.thinkingEnabled,
        })
      } finally {
        unregisterAbortHandler?.()
      }
      return
    }

    await this.initPi()

    if (!this.piModule) {
      yield { type: 'error', message: 'Pi SDK not available' }
      yield { type: 'done' }
      return
    }
    await this.refreshPiState()

    const { createAgentSession, DefaultResourceLoader } = this.piModule
    const agentWorkspace = await ensureAgentWorkspace()

    const model: any = await resolveModelRef(this.modelRuntime, options.model)

    let resourceLoader: any
    try {
      resourceLoader = new DefaultResourceLoader({
        cwd: agentWorkspace.cwd,
        agentDir: agentWorkspace.agentDir,
        agentsFilesOverride: (base: { agentsFiles: Array<{ path: string; content: string }> }) => filterAgentContextFiles(base, agentWorkspace),
        systemPromptOverride: (baseSystemPrompt?: string) => baseSystemPrompt?.trim() || DEFAULT_CHAT_SYSTEM_PROMPT,
      })
      await resourceLoader.reload()
    } catch (err) {
      console.error('[PiService] ResourceLoader error for compaction:', err)
      yield { type: 'error', message: `ResourceLoader init failed: ${(err as Error).message}` }
      yield { type: 'done' }
      return
    }

    const sessionManager = await this.resolveSessionManager(
      options.conversationId,
      options.branchId,
      agentWorkspace.cwd
    )

    let session: any
    try {
      const result = await createAgentSession({
        sessionManager,
        settingsManager: createSessionSettings(agentWorkspace.cwd, agentWorkspace.agentDir),
        modelRuntime: this.modelRuntime,
        ...(model ? { model: this.modelForSession(model) } : {}),
        resourceLoader,
        customTools: this.createWorkspaceToolOverrides(agentWorkspace.cwd),
      })
      session = result.session
    } catch (err) {
      console.error('[PiService] Compaction session creation failed:', err)
      yield { type: 'error', message: `Session creation failed: ${(err as Error).message}` }
      yield { type: 'done' }
      return
    }

    session.setThinkingLevel(resolveSessionThinkingLevel(options))
    let unregisterAbortHandler: (() => void) | null = null
    let releaseLlama: (() => void) | null = null

    try {
      releaseLlama = (await llamaCppServiceManager.acquire()).release
      if (options._cancelled) {
        unregisterAbortHandler = chatStreamControl.registerAbortHandler(options._cancelled, () => {
          session.abortCompaction?.()
        })
      }

      yield { type: 'compaction_start' }
      console.log('[PiService] Sending /compact to Pi SDK', options.customInstructions ? 'with custom instructions' : '')

      const result = await session.compact(options.customInstructions)
      if (options._cancelled && chatStreamControl.isCancelled(options._cancelled)) return

      yield {
        type: 'compaction_complete',
        summary: result.summary,
        tokensBefore: result.tokensBefore,
        estimatedTokensAfter: result.estimatedTokensAfter,
      }

      const contextWindow = Number(session.model?.contextWindow || 0)
      const tokens = typeof result.estimatedTokensAfter === 'number' ? result.estimatedTokensAfter : null
      yield {
        type: 'context_usage',
        tokens,
        contextWindow,
        percent: contextWindow > 0 && tokens !== null ? (tokens / contextWindow) * 100 : null,
        model: modelRefOf(session.model),
      }
      yield { type: 'done' }
    } catch (err) {
      if (!(options._cancelled && chatStreamControl.isCancelled(options._cancelled))) {
        yield { type: 'error', message: `上下文压缩失败：${(err as Error).message || '未知错误'}` }
        yield { type: 'done' }
      }
    } finally {
      if (options.conversationId && options.branchId) {
        await this.savePiSessionInfo(options.conversationId, options.branchId, session)
      }
      releaseLlama?.()
      unregisterAbortHandler?.()
      agentInteractionRegistry.cancelByStream(options.assistantMessageId || '', 'session_disposed')
      try {
        await session.dispose()
      } catch (err) {
        console.warn('[PiService] Compaction session dispose failed:', (err as Error).message)
      }
    }
  }

  /** Best-effort canonical persistence for failures before prompt() takes ownership. */
  async persistFailedTurn(options: {
    conversationId?: string
    branchId?: string
    prompt: string
    errorMessage: string
    sessionManager?: any
    sessionFile?: string
    initialLeafId?: string | null
    model?: string
    assistantModel?: any
  }): Promise<boolean> {
    if (!options.conversationId || !options.branchId || !options.errorMessage) return false

    try {
      let sessionManager = options.sessionManager
      if (!sessionManager) {
        await this.initPi()
        if (!this.piModule) return false
        const agentWorkspace = await ensureAgentWorkspace()
        if (options.sessionFile && await this.fileExists(options.sessionFile)) {
          const { SessionManager } = this.piModule
          sessionManager = SessionManager.open(
            options.sessionFile,
            join(config.dataDir, '.pi', 'agent', 'sessions'),
            agentWorkspace.cwd,
          )
        } else {
          sessionManager = await this.resolveSessionManager(
            options.conversationId,
            options.branchId,
            agentWorkspace.cwd
          )
        }
      }

      let assistantModel = options.assistantModel
      try {
        if (!assistantModel && options.model) {
          assistantModel = await resolveModelRef(this.modelRuntime, options.model)
        }
        if (!assistantModel) {
          const available = await this.modelRuntime?.getAvailable?.() || []
          assistantModel = available[0]
        }
      } catch {
        // Reuse the previous assistant identity (or the helper's neutral
        // fallback) rather than losing canonical persistence altogether.
      }

      const initialLeafId = options.initialLeafId !== undefined
        ? options.initialLeafId
        : sessionManager.getLeafId?.() || null
      persistFailedPromptIfMissing(
        sessionManager,
        initialLeafId,
        options.prompt,
        options.errorMessage,
        assistantModel,
      )

      const sessionFile = sessionManager.getSessionFile?.()
      if (!sessionFile) return false
      await savePiSessionMetadata(options.conversationId, options.branchId, {
        sessionFile,
        sessionId: sessionManager.getSessionId?.(),
        leafEntryId: sessionManager.getLeafId?.() || null,
        updatedAt: new Date().toISOString(),
      })
      return true
    } catch (err) {
      console.warn('[PiService] Failed to persist errored turn:', (err as Error).message)
      return false
    }
  }

  async *completeEvents(options: {
    conversationId?: string
    branchId?: string
    userMessageId?: string
    assistantMessageId?: string
    model?: string
    systemPrompt?: string
    prompt: string
    reasoningEffort?: string
    thinkingEnabled?: boolean
    retryMessageId?: string
    _cancelled?: string  // messageId to check for cancellation
  }): AsyncGenerator<ChatEvent> {
    if (options.conversationId && options.branchId && options.assistantMessageId) {
      const key = { conversationId: options.conversationId, branchId: options.branchId }
      let unregisterAbortHandler: (() => void) | null = null
      if (options._cancelled) {
        unregisterAbortHandler = chatStreamControl.registerAbortHandler(options._cancelled, () => {
          void this.getRuntimeRegistry().abort(key, options.assistantMessageId!)
        })
      }
      try {
        yield* this.getRuntimeRegistry().prompt({
          key,
          runId: options.assistantMessageId,
          prompt: options.prompt,
          userMessageId: options.userMessageId,
          assistantMessageId: options.assistantMessageId,
          model: options.model,
          thinkingLevel: options.reasoningEffort,
          thinkingEnabled: options.thinkingEnabled,
          retryMessageId: options.retryMessageId,
        })
      } finally {
        unregisterAbortHandler?.()
      }
      return
    }

    await this.initPi()

    if (!this.piModule) {
      yield { type: 'error', message: 'Pi SDK not available' }
      yield { type: 'done' }
      return
    }
    await this.refreshPiState()

    const { createAgentSession, DefaultResourceLoader } = this.piModule
    const agentWorkspace = await ensureAgentWorkspace()
    let emitInteractionEvent: ((event: ChatEvent) => void) | null = null
    const yarcTools = await this.createYarcTools({
      conversationId: options.conversationId,
      branchId: options.branchId,
      streamMessageId: options.assistantMessageId,
      cwd: agentWorkspace.cwd,
      emit: (event) => emitInteractionEvent?.(event),
    })
    const enabledTools = this.filterChatTools(yarcTools)

    // Resolve model: use requested model or fall back to first available
    const model: any = await resolveModelRef(this.modelRuntime, options.model)

    // Resolve the persistent session before fallible resource/session setup so
    // a setup error can still be represented by canonical user/error entries.
    const sessionManager = await this.resolveSessionManager(
      options.conversationId,
      options.branchId,
      agentWorkspace.cwd
    )
    const initialLeafId = sessionManager.getLeafId?.() || null

    // Keep Pi scoped to YARC's data directory so paper parse output, notes,
    // project .pi resources, and skills all live under one runtime root.
    let resourceLoader: any
    try {
      resourceLoader = new DefaultResourceLoader({
        cwd: agentWorkspace.cwd,
        agentDir: agentWorkspace.agentDir,
        agentsFilesOverride: (base: { agentsFiles: Array<{ path: string; content: string }> }) => filterAgentContextFiles(base, agentWorkspace),
        systemPromptOverride: (baseSystemPrompt?: string) => {
          if (options.systemPrompt !== undefined) return options.systemPrompt
          return baseSystemPrompt?.trim() || DEFAULT_CHAT_SYSTEM_PROMPT
        },
      })
      await resourceLoader.reload()
    } catch (err) {
      console.error('[PiService] ResourceLoader error:', err)
      const message = `ResourceLoader init failed: ${(err as Error).message}`
      await this.persistFailedTurn({ ...options, errorMessage: message, sessionManager, initialLeafId, assistantModel: model })
      yield { type: 'error', message }
      yield { type: 'done' }
      return
    }

    let session: any
    try {
      const result = await createAgentSession({
        sessionManager,
        settingsManager: createSessionSettings(agentWorkspace.cwd, agentWorkspace.agentDir),
        modelRuntime: this.modelRuntime,
        ...(model ? { model: this.modelForSession(model) } : {}),
        customTools: [...this.createWorkspaceToolOverrides(agentWorkspace.cwd,
          () => (resourceLoader.getSkills?.().skills || []).map((skill: { filePath: string }) => skill.filePath)), ...enabledTools],
        resourceLoader,
      })
      session = result.session

      // Apply the UI's independent thinking-enabled flag and the actual level.
      // Always set it explicitly so a reopened session cannot override the
      // current chat selector.
      session.setThinkingLevel(resolveSessionThinkingLevel(options))
    } catch (err) {
      console.error('[PiService] createAgentSession error:', err)
      const message = `Session creation failed: ${(err as Error).message}`
      await this.persistFailedTurn({ ...options, errorMessage: message, sessionManager, initialLeafId, assistantModel: model })
      yield { type: 'error', message }
      yield { type: 'done' }
      return
    }

    let unregisterAbortHandler: (() => void) | null = null
    let promptError: string | null = null
    let releaseLlama: (() => void) | null = null

    try {
      releaseLlama = (await llamaCppServiceManager.acquire()).release
      const queue: ChatEvent[] = []
      let resolve: (() => void) | null = null

      const push = (event: ChatEvent) => {
        queue.push(event)
        if (resolve) { resolve(); resolve = null }
      }
      let terminalQueued = false
      let errorQueued = false
      let pendingAssistantError: string | null = null
      const pushError = (message: string) => {
        if (errorQueued) return
        errorQueued = true
        push({ type: 'error', message: message || 'Pi error' })
      }
      const queueAssistantError = (message: string) => {
        pendingAssistantError = message || 'Pi error'
      }
      const flushAssistantError = () => {
        if (!pendingAssistantError) return
        const message = pendingAssistantError
        pendingAssistantError = null
        pushError(message)
      }
      const pushDone = () => {
        if (terminalQueued) return
        terminalQueued = true
        push({ type: 'done' })
      }
      let abortPromise: Promise<unknown> | null = null
      const requestAbort = () => {
        if (!abortPromise) {
          abortPromise = Promise.resolve(session.abort()).catch((err) => {
            console.warn('[PiService] Session abort failed:', (err as Error).message)
          })
        }
        return abortPromise
      }
      emitInteractionEvent = push

      if (options._cancelled) {
        unregisterAbortHandler = chatStreamControl.registerAbortHandler(options._cancelled, () => {
          void requestAbort()
          if (resolve) { resolve(); resolve = null }
        })
      }

      // Bind a Web/RPC-style UI context so Pi extensions using ctx.ui.confirm/select/input/notify
      // can interact through YARC instead of failing with no_ui. ctx.ui.custom remains degraded.
      try {
        await session.bindExtensions?.({
          uiContext: this.createWebUIContext({
            conversationId: options.conversationId,
            branchId: options.branchId,
            streamMessageId: options.assistantMessageId,
            emit: push,
          }),
          mode: 'rpc',
          onError: (err: any) => console.warn('[PiService] extension error:', err),
        })
      } catch (err) {
        console.warn('[PiService] Web UIContext binding failed:', err)
      }

      // Emit session state so frontend can display current model/thinking
      try {
        const available = await this.filterByEnabledModels(await this.modelRuntime?.getAvailable() || [])
        push({
          type: 'session_state',
          model: modelRefOf(session.model) || '',
          thinkingLevel: session.thinkingLevel || 'off',
          models: (available || []).map((m: any) => ({ id: toModelRef(m), model: m.id, name: m.name, provider: m.provider, reasoning: m.reasoning })),
        })
      } catch { /* ignore */ }

      const toolContext = new Map<string, { name: string; args: any }>()
      const pushContextUsage = () => {
        try {
          const usage = session.getContextUsage?.()
          const contextWindow = Number(usage?.contextWindow ?? session.model?.contextWindow ?? 0)
          const tokens = usage?.tokens ?? null
          push({
            type: 'context_usage',
            tokens,
            contextWindow,
            percent: usage?.percent ?? (contextWindow > 0 && tokens !== null ? (tokens / contextWindow) * 100 : null),
            model: modelRefOf(session.model),
          })
        } catch { /* non-fatal */ }
      }

      const unsubscribe = session.subscribe((event: any) => {
        if (event.type === 'message_update') {
          const update = event.assistantMessageEvent
          if (update?.type === 'text_delta' && update.delta) {
            push({ type: 'text', content: String(update.delta) })
          } else if (update?.type === 'thinking_delta' && update.delta) {
            push({ type: 'thinking', content: String(update.delta) })
          } else if (update?.type === 'toolcall_delta' && update.delta) {
            // Pi AI exposes provider tool-input streaming as toolcall_delta.
            // Forward it before tool_execution_start so long write calls are
            // visible while the model is still generating their arguments.
            const block = update.partial?.content?.[update.contentIndex]
            const toolCallId = String(block?.type === 'toolCall' ? block.id : '')
              || `${options.assistantMessageId || 'tool'}:${update.contentIndex}`
            const toolName = block?.type === 'toolCall' ? String(block.name || '') : undefined
            push({
              type: 'tool_call_delta',
              toolCallId,
              ...(toolName ? { toolName } : {}),
              inputDelta: String(update.delta),
            })
          } else if (update?.type === 'error') {
            // This may be an intermediate error that Pi will retry. Keep it
            // pending until agent_end tells us whether Pi will retry, so the
            // frontend does not finalize/reload a turn that is still running.
            queueAssistantError(update.error?.errorMessage || 'Pi error')
          }
        } else if (event.type === 'tool_execution_start') {
          const toolCallId = String(event.toolCallId || '')
          const toolName = String(event.toolName || 'tool')
          const args = event.args || {}
          toolContext.set(toolCallId, { name: toolName, args })
          this.emitAgentToolEvent('started', toolName, args, undefined, false)
          push({
            type: 'tool_call',
            toolCallId,
            toolName,
            input: JSON.stringify(args),
          })
          pushContextUsage()
        } else if (event.type === 'tool_execution_end') {
          const toolCallId = String(event.toolCallId || '')
          const ctx = toolContext.get(toolCallId)
          push({
            type: 'tool_result',
            toolCallId,
            result: this.formatToolResult(event.result, event.isError),
          })
          pushContextUsage()
          if (ctx) this.emitAgentToolEvent(event.isError ? 'failed' : 'completed', ctx.name, ctx.args, event.result, !!event.isError)
          if (ctx?.name === 'yarc_search_papers' && !event.isError) {
            const details = event.result?.details || {}
            if (details.action === 'search' && Array.isArray(details.papers)) {
              push({
                type: 'search_results',
                toolCallId,
                query: String(details.query || ctx.args?.query || ''),
                source: details.source || ctx.args?.source || 'semantic_scholar',
                field: details.field || ctx.args?.field || 'all',
                page: Number(details.page || ctx.args?.page || 1),
                limit: Number(details.limit || ctx.args?.limit || details.papers.length || 20),
                total: Number(details.total || details.papers.length || 0),
                totalPages: Number(details.totalPages || 0),
                hasNextPage: Boolean(details.hasNextPage || false),
                nextPage: details.nextPage ?? null,
                papers: details.papers,
                earlyAccess: Boolean(details.earlyAccess || ctx.args?.earlyAccess || false),
                publication: details.publication || ctx.args?.publication,
              })
            }
          }
        } else if (event.type === 'agent_end') {
          // Pi can emit agent_end before an automatic retry. Do not expose an
          // intermediate provider error as terminal; clear it and keep
          // consuming the session until the retry settles.
          if (event.willRetry) {
            pendingAssistantError = null
          } else {
            flushAssistantError()
            pushDone()
          }
        } else if (event.type === 'message_end') {
          // AgentSession persists message_end after notifying subscribers.
          // Defer the mapping lookup to a microtask so getLeafId() points at
          // the entry just written, not the previous fork leaf.
          const msg = event.message
          if (msg?.role === 'user' && options.conversationId && options.userMessageId && session.sessionFile) {
            queueMicrotask(() => {
              try {
                const entryId = session.sessionManager?.getLeafId?.()
                if (entryId) {
                  push({
                    type: 'pi_user_entry',
                    conversationId: options.conversationId!,
                    messageId: options.userMessageId!,
                    entryId,
                    sessionFile: session.sessionFile!,
                  })
                }
              } catch { /* non-fatal */ }
            })
          }
          if (msg?.role === 'assistant' && options.conversationId && options.assistantMessageId && session.sessionFile) {
            queueMicrotask(() => {
              try {
                const entryId = session.sessionManager?.getLeafId?.()
                if (entryId) {
                  push({
                    type: 'pi_assistant_entry',
                    conversationId: options.conversationId!,
                    messageId: options.assistantMessageId!,
                    entryId,
                    sessionFile: session.sessionFile!,
                  })
                }
              } catch { /* non-fatal */ }
            })
          }
          if (msg?.role === 'assistant') {
            if (msg.stopReason === 'error' || msg.stopReason === 'aborted' || msg.errorMessage) {
              queueAssistantError(msg.errorMessage || (msg.stopReason === 'aborted' ? 'Request aborted' : 'Pi error'))
            } else {
              // A successful assistant message supersedes an earlier
              // message_update error that did not lead to a retry.
              pendingAssistantError = null
            }
          }
        }
      })

      // Fire the prompt (non-blocking for the yield loop below).
      console.log('[PiService] Sending prompt to agent:', options.prompt.slice(0, 200) + (options.prompt.length > 200 ? '...' : ''))
      const promptPromise = session.prompt(options.prompt)
        .then(() => {
          // Registered extension slash commands may finish without starting an
          // agent turn, so they do not emit agent_end. Close the web stream once
          // the SDK command handler itself has completed.
          flushAssistantError()
          pushDone()
        })
        .catch((err: Error) => {
          promptError = err.message || 'Pi error'
          pendingAssistantError = null
          pushError(promptError)
          pushDone()
        })

      // Yield events as they arrive
      while (true) {
        // Cancellation is terminal, but still drain the Pi events generated by
        // abort(). Otherwise the persisted `Request aborted` message never
        // reaches the client until the next page refresh.
        if (options._cancelled && chatStreamControl.isCancelled(options._cancelled)) {
          await requestAbort()
          unregisterAbortHandler?.()
          unregisterAbortHandler = null
          await promptPromise
          unsubscribe()

          const pending = queue.splice(0)
          let sawError = errorQueued
          for (const evt of pending) {
            if (evt.type === 'error') sawError = true
            if (evt.type !== 'done') yield evt
          }
          if (!sawError) {
            promptError = 'Request aborted'
            yield { type: 'error', message: promptError }
          }
          yield { type: 'done' }
          return
        }

        if (queue.length === 0) {
          await new Promise<void>(r => { resolve = r })
        }
        while (queue.length > 0) {
          const evt = queue.shift()!
          yield evt
          if (evt.type === 'done') {
            unregisterAbortHandler?.()
            unregisterAbortHandler = null
            unsubscribe()
            await promptPromise
            return
          }
        }
      }
    } finally {
      if (promptError) {
        try {
          persistFailedPromptIfMissing(session.sessionManager, initialLeafId, options.prompt, promptError, session.model)
        } catch (err) {
          console.warn('[PiService] Failed to persist errored prompt:', (err as Error).message)
        }
      }

      // Persist the Pi session file path so the next turn reopens this session.
      if (options.conversationId && options.branchId) {
        await this.savePiSessionInfo(options.conversationId, options.branchId, session)
      }
      releaseLlama?.()
      unregisterAbortHandler?.()
      agentInteractionRegistry.cancelByStream(options.assistantMessageId || '', 'session_disposed')
      emitInteractionEvent = null
      try {
        await session.dispose()
      } catch (err) {
        console.warn('[PiService] Session dispose failed:', (err as Error).message)
      }
    }
  }

  private createWorkspaceToolOverrides(cwd: string, getSkillFiles: () => readonly string[] = () => []): any[] {
    if (!this.piModule) return []
    const {
      createEditToolDefinition,
      createReadToolDefinition,
      createWriteToolDefinition,
    } = this.piModule
    if (typeof createEditToolDefinition !== 'function' || typeof createWriteToolDefinition !== 'function') return []

    const agentReadBases = new Map<string, string>()
    const resolveToolPath = async (absolutePath: string) => {
      const target = resolve(absolutePath)
      const relativePath = relative(resolve(cwd), target).replace(/\\/g, '/')
      if (relativePath !== '..' && !relativePath.startsWith('../')) return target

      // Other research projects are reachable read/write, e.g. ../<directoryName>/notes.md
      // from a project root. Validate like Project File paths (.git, symlinks);
      // liveFileService then routes the access to that project's live-file service.
      const project = await findProjectForAbsolutePath(target)
      if (project) {
        await resolveProjectPath(project.projectId, project.relativePath, { allowMissing: true })
        return target
      }

      const sharedPath = resolvePublicSharedFileReference(relativePath)
      if (!sharedPath) throw new Error('Path is outside the current workspace, other research projects and public data files')
      const sharedTarget = resolve(config.filesDir, sharedPath)
      await assertGlobalFilesPathSafe(config.filesDir, sharedTarget)
      return sharedTarget
    }
    const resolveReadPath = async (absolutePath: string) =>
      await resolveLoadedSkillReadPath(absolutePath, getSkillFiles()) ?? await resolveToolPath(absolutePath)
    const readFile = async (absolutePath: string) => {
      const mappedPath = await resolveReadPath(absolutePath)
      const buffer = await liveFileService.readAgentFile(mappedPath)
      agentReadBases.set(absolutePath, buffer.toString('utf-8'))
      return buffer
    }
    const readOperations = {
      readFile,
      access: async (absolutePath: string) => liveFileService.accessAgentFile(await resolveReadPath(absolutePath)),
      detectImageMimeType: async (absolutePath: string) => {
        const mimeTypes: Record<string, string> = {
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.png': 'image/png',
          '.gif': 'image/gif',
          '.webp': 'image/webp',
          '.bmp': 'image/bmp',
        }
        return mimeTypes[extname(absolutePath).toLowerCase()] || null
      },
    }
    const editOperations = {
      ...readOperations,
      // Editing must not inherit the read-only skill exception, even for its
      // preliminary access/read operations.
      access: async (absolutePath: string) => liveFileService.accessAgentFile(await resolveToolPath(absolutePath)),
      readFile: async (absolutePath: string) => {
        const mappedPath = await resolveToolPath(absolutePath)
        const buffer = await liveFileService.readAgentFile(mappedPath)
        agentReadBases.set(absolutePath, buffer.toString('utf-8'))
        return buffer
      },
      writeFile: async (absolutePath: string, content: string) => {
        const mappedPath = await resolveToolPath(absolutePath)
        const baseContent = agentReadBases.get(absolutePath)
        agentReadBases.delete(absolutePath)
        return liveFileService.writeAgentFile(mappedPath, content, baseContent)
      },
    }
    const writeOperations = {
      writeFile: async (absolutePath: string, content: string) => {
        const mappedPath = await resolveToolPath(absolutePath)
        const baseContent = agentReadBases.get(absolutePath)
        agentReadBases.delete(absolutePath)
        return liveFileService.writeAgentFile(mappedPath, content, baseContent)
      },
      mkdir: async (directory: string) => {
        await mkdir(await resolveToolPath(directory), { recursive: true })
      },
    }

    const definitions: any[] = [
      createReadToolDefinition(cwd, { operations: readOperations }),
      createEditToolDefinition(cwd, { operations: editOperations }),
      createWriteToolDefinition(cwd, { operations: writeOperations }),
    ]

    // Keep Pi's built-in bash tool. It runs in the AgentSession/Runtime Worker
    // and must not be wrapped in the global live-file mutation lock: arbitrary
    // shell commands can run for a long time and their target files are not
    // knowable before execution.
    return definitions
  }

  private filterChatTools(tools: any[]) {
    const setting = config.piChatTools.trim()
    if (!setting || setting === 'all') return tools
    if (setting === 'none') return []

    const allowed = new Set(
      setting
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean)
    )
    return tools.filter((tool: any) => allowed.has(tool.name))
  }

  private emitAgentToolEvent(
    status: 'started' | 'completed' | 'failed',
    toolName: string,
    args: any,
    result?: any,
    isError?: boolean
  ) {
    if (!toolName.startsWith('yarc_')) return

    const details = result?.details || {}
    const message = status === 'started'
      ? `${toolName} started`
      : this.formatToolResult(result, isError).slice(0, 600)
    const paperId = details.paper?.id || details.note?.paperId || details.papers?.[0]?.id || details.changedPaperIds?.[0] || args?.paperId || args?.paperIds?.[0]

    sseHub.emit({
      type: 'agent-action',
      status,
      toolName,
      paperId,
      message,
      at: new Date().toISOString(),
    })

    if (status !== 'completed' || isError) return

    // yarc_search_papers
    if (toolName === 'yarc_search_papers' && details.action === 'search' && Array.isArray(details.papers)) {
      sseHub.emit({
        type: 'search-results',
        query: String(details.query || args?.query || ''),
        source: details.source || args?.source || 'semantic_scholar',
        field: details.field || args?.field || 'all',
        page: Number(details.page || args?.page || 1),
        limit: Number(details.limit || args?.limit || details.papers.length || 20),
        total: Number(details.total || details.papers.length || 0),
        totalPages: Number(details.totalPages || 0),
        hasNextPage: Boolean(details.hasNextPage || false),
        nextPage: details.nextPage ?? null,
        papers: details.papers,
        at: new Date().toISOString(),
      })
      return
    }

    emitYarcLibraryChange(toolName, args, details)
  }

  private formatToolResult(result: any, isError?: boolean): string {
    if (typeof result === 'string') return result.slice(0, 4000)
    const content = Array.isArray(result?.content)
      ? result.content.map((item: any) => (item?.type === 'text' ? item.text : '')).filter(Boolean).join('\n')
      : ''
    if (content) return content.slice(0, 4000)
    const text = JSON.stringify(result ?? { isError: !!isError })
    return text.length > 4000 ? `${text.slice(0, 4000)}…` : text
  }

  /**
   * Return the Pi runtime's advertised thinking levels for the settings UI.
   *
   * Pi does not expose a standalone runtime constant for these levels; model
   * metadata is its public capability source. The YARC defaults make a new
   * custom model immediately configurable with the usual five controls, while
   * runtime-advertised levels such as `minimal` and `max` are added dynamically.
   */
  async listThinkingLevels(): Promise<{ levels: string[]; defaultLevels: string[] }> {
    try {
      await this.initPi()
      const models = this.modelRuntime ? await this.modelRuntime.getAvailable() : []
      const runtimeLevels = models.flatMap((model: any) =>
        Object.keys(model.thinkingLevelMap || {}).filter(level => level !== 'off')
      )
      return {
        // Pi 0.83 exposes this canonical set through its SDK model metadata;
        // include all current levels so a custom model can opt into `max` even
        // before another configured model advertises it. `off` is deliberately
        // excluded because it is a session toggle, not a model mapping.
        levels: orderThinkingLevels([...PI_THINKING_LEVEL_ORDER, ...runtimeLevels]),
        defaultLevels: [...DEFAULT_THINKING_LEVELS],
      }
    } catch (err) {
      console.warn('[PiService] Failed to read Pi thinking levels:', err)
      return { levels: [...PI_THINKING_LEVEL_ORDER], defaultLevels: [...DEFAULT_THINKING_LEVELS] }
    }
  }

  async listModels(force = false): Promise<any> {
    try {
      await this.initPi()
      if (force) {
        await this.modelRuntime?.refresh({ allowNetwork: true, force: true })
      }
    } catch (err) {
      console.error('[PiService] listModels reload/init failed:', err)
    }

    if (!this.modelRuntime) {
      return { models: [], source: 'unavailable' }
    }

    try {
      const allModels = await this.modelRuntime.getAvailable()
      const enabledModels = await this.filterByEnabledModels(allModels)
      const models = enabledModels
        .map((m: any) => ({
          // Canonical `provider/modelId`: bare ids collide across providers.
          id: toModelRef(m),
          model: m.id,
          name: m.name || m.id,
          provider: m.provider,
          reasoning: m.reasoning ?? false,
          contextWindow: m.contextWindow,
          maxTokens: m.maxTokens,
          cost: m.cost,
          // Pi uses null to mean hidden/unsupported. YARC starts with its
          // default actual thinking levels and adds explicitly mapped Pi levels
          // (such as `minimal` or `max`), independent of JSON insertion order.
          // `off` is always added by the chat UI for reasoning models.
          thinkingLevels: m.reasoning
            ? orderThinkingLevels([
              ...DEFAULT_THINKING_LEVELS.filter(level => m.thinkingLevelMap?.[level] !== null),
              ...Object.entries(m.thinkingLevelMap || {})
                .filter(([level, value]) => level !== 'off' && value !== null)
                .map(([level]) => level),
            ])
            : undefined,
        }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))

      return {
        models,
        source: 'pi',
      }
    } catch (err) {
      console.warn('[PiService] Failed to list models:', err)
      return { models: [], source: 'error' }
    }
  }

  async *complete(options: any): AsyncGenerator<string> {
    for await (const event of this.completeEvents(options)) {
      if (event.type === 'text') yield event.content || ''
    }
  }
}

export const piService = new PiService()
