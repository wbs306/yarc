// Where the AI chat panel lives. Writing (LaTeX / Markdown with a preview)
// and everything else remember their own form and open state.

/** docked: right column that narrows the workbench; floating: overlay; left: shares the left panel slot (experimental). */
export type ChatForm = 'docked' | 'floating' | 'left'
export type ChatContext = 'writing' | 'default'

export const DEFAULT_CHAT_FORMS: Record<ChatContext, ChatForm> = {
  default: 'docked',
  writing: 'docked',
}

export function parseChatForm(raw: string | null | undefined, fallback: ChatForm): ChatForm {
  return raw === 'docked' || raw === 'floating' || raw === 'left' ? raw : fallback
}

/** The experimental left dock falls back to docking on the right when disabled. */
export function effectiveChatForm(form: ChatForm, leftDockEnabled: boolean): ChatForm {
  return form === 'left' && !leftDockEnabled ? 'docked' : form
}

export function chatContextFor(state: { fileViewVisible: boolean; proseFile: boolean }): ChatContext {
  return state.fileViewVisible && state.proseFile ? 'writing' : 'default'
}
