import 'dotenv/config'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

// Resolve to project-root/data so paths work regardless of CWD
// (e.g. when running via pnpm --filter @yarc/api from apps/api/).
const defaultDataDir = resolve(__dirname, '../../../..', 'data')

const dataDir = process.env.DATA_DIR || defaultDataDir

export const config = {
  port: parseInt(process.env.PORT || '3000'),
  databaseUrl: process.env.DATABASE_URL || 'postgresql://yarc:yarc@localhost:5432/yarc',
  jwtSecret: process.env.JWT_SECRET || 'dev-secret',
  passwordHash: process.env.PASSWORD_HASH || '',
  nodeEnv: process.env.NODE_ENV || 'development',
  dataDir,
  filesDir: process.env.FILES_DIR || dataDir,
  papersDir: process.env.PAPERS_DIR || resolve(dataDir, 'papers'),
  projectsDir: process.env.PROJECTS_DIR || resolve(dataDir, 'projects'),
  projectHistoryDir: process.env.PROJECT_HISTORY_DIR || resolve(dataDir, '.project-history'),
  // MinerU provider: 'local' (self-hosted /file_parse, default) or 'cloud'
  // (mineru.net precision API). Other values are rejected at parse time.
  mineruProvider: (process.env.MINERU_PROVIDER || 'local').trim().toLowerCase(),
  mineruApiUrl: process.env.MINERU_API_URL || 'http://localhost:8000',
  mineruApiToken: process.env.MINERU_API_TOKEN?.trim() || '',
  mineruCloudApiUrl: process.env.MINERU_CLOUD_API_URL || 'https://mineru.net/api/v4',
  mineruCloudModelVersion: process.env.MINERU_CLOUD_MODEL_VERSION?.trim() || 'vlm',
  mineruCloudTimeoutMs: parseInt(process.env.MINERU_CLOUD_TIMEOUT_MS || '1800000'),
  mineruStartCommand: process.env.MINERU_START_COMMAND || '',
  mineruStopCommand: process.env.MINERU_STOP_COMMAND || '',
  mineruStartCwd: process.env.MINERU_START_CWD || undefined,
  mineruHealthUrl: process.env.MINERU_HEALTH_URL || '',
  mineruStartTimeoutMs: parseInt(process.env.MINERU_START_TIMEOUT_MS || '120000'),
  mineruIdleTtlMs: parseInt(process.env.MINERU_IDLE_TTL_MS || '300000'),
  embeddingApiUrl: process.env.EMBEDDING_API_URL || 'http://localhost:15263/v1/embeddings',
  embeddingModel: process.env.EMBEDDING_MODEL || 'Qwen3-Embedding-8B',
  embeddingDimensions: parseInt(process.env.EMBEDDING_DIMENSIONS || '1536'),
  llamaCppOnDemand: process.env.LLAMA_CPP_ON_DEMAND?.toLowerCase() === 'true',
  llamaCppStartCommand: process.env.LLAMA_CPP_START_COMMAND || '',
  llamaCppStopCommand: process.env.LLAMA_CPP_STOP_COMMAND || '',
  llamaCppStartCwd: process.env.LLAMA_CPP_START_CWD || undefined,
  llamaCppHealthUrl: process.env.LLAMA_CPP_HEALTH_URL || '',
  llamaCppStartTimeoutMs: parseInt(process.env.LLAMA_CPP_START_TIMEOUT_MS || '120000'),
  llamaCppIdleTtlMs: parseInt(process.env.LLAMA_CPP_IDLE_TTL_MS || '300000'),
  piCliCommand: process.env.PI_CLI_COMMAND || 'pi',
  piChatTimeoutMs: parseInt(process.env.PI_CHAT_TIMEOUT_MS || '120000'),
  summaryTimeoutMs: parseInt(process.env.SUMMARY_TIMEOUT_MS || '300000'),
  piChatTools: process.env.PI_CHAT_TOOLS || 'all',
  antigravityToken: process.env.ANTIGRAVITY_YARC_TOKEN || '',
  antigravityAllowExternal: (process.env.ANTIGRAVITY_ALLOW_EXTERNAL_SEARCH?.trim().toLowerCase() || 'true') === 'true',
  piRuntimeIdleTtlMs: parseInt(process.env.PI_RUNTIME_IDLE_TTL_MS || '900000'),
  piRuntimeMaxActive: parseInt(process.env.PI_RUNTIME_MAX_ACTIVE || '12'),
  piRuntimeStartTimeoutMs: parseInt(process.env.PI_RUNTIME_START_TIMEOUT_MS || '30000'),
  piRuntimeJournalRetentionMs: parseInt(process.env.PI_RUNTIME_JOURNAL_RETENTION_MS || '86400000'),
  piExtensionUiTimeoutMs: parseInt(process.env.PI_EXTENSION_UI_TIMEOUT_MS || '300000'),
  piSessionDurability: process.env.PI_SESSION_DURABILITY === 'normal' ? 'normal' : 'strict',
  latexEnabled: process.env.LATEX_ENABLED !== 'false',
  latexCleanupEnabled: process.env.LATEX_CLEANUP_ENABLED !== 'false',
  latexDockerCommand: process.env.LATEX_DOCKER_COMMAND || 'docker',
  latexIncrementalEnabled: process.env.LATEX_INCREMENTAL_ENABLED !== 'false',
  latexDockerImage: process.env.LATEX_DOCKER_IMAGE || 'texlive/texlive:latest',
  latexBuildTimeoutMs: parseInt(process.env.LATEX_BUILD_TIMEOUT_MS || '120000'),
  latexMaxConcurrent: parseInt(process.env.LATEX_MAX_CONCURRENT || '2'),
  latexMaxSourceBytes: parseInt(process.env.LATEX_MAX_SOURCE_BYTES || String(100 * 1024 * 1024)),
  latexMaxSourceFiles: parseInt(process.env.LATEX_MAX_SOURCE_FILES || '2000'),
  latexMaxLogBytes: parseInt(process.env.LATEX_MAX_LOG_BYTES || String(4 * 1024 * 1024)),
  latexMemoryMb: parseInt(process.env.LATEX_MEMORY_MB || '1024'),
  latexCpus: process.env.LATEX_CPUS || '2',
  latexPidsLimit: parseInt(process.env.LATEX_PIDS_LIMIT || '128'),
  latexTmpfsMb: parseInt(process.env.LATEX_TMPFS_MB || '256'),
  latexOutputDir: resolve(dataDir, process.env.LATEX_OUTPUT_DIR || '.latex-builds'),
  maxFileSize: 50 * 1024 * 1024,
  pdfCacheDays: parseInt(process.env.PDF_CACHE_DAYS || '2'),
  cors: {
    origin: process.env.CORS_ORIGIN || 'http://localhost:3000',
  },
  ieeeApiKey: process.env.IEEE_API_KEY || '',
  semanticScholarApiKey: process.env.SEMANTIC_SCHOLAR_API_KEY || '',
}
