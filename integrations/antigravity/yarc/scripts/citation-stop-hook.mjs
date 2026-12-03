import { createCitationSync } from './citation-sync.mjs'

// A hook must never block the conversation or emit transcript data. The panel
// reads the local reference-only cache; no backend credentials are needed here.
try {
  let raw = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    raw += chunk
    if (raw.length > 1024 * 1024) throw new Error('Payload too large')
  }
  await createCitationSync({ pluginRoot: process.cwd() }).capture(JSON.parse(raw))
} catch { /* Fail open. Keep the host conversation usable. */ }
process.stdout.write('{"decision":"allow"}\n')
