import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { EditorView } from '@codemirror/view'
import type { Extension } from '@codemirror/state'
import { tags as t } from '@lezer/highlight'
import { githubLightStyle, githubDarkStyle } from '@uiw/codemirror-theme-github'
import { vscodeLightStyle, vscodeDarkStyle } from '@uiw/codemirror-theme-vscode'
import { draculaDarkStyle } from '@uiw/codemirror-theme-dracula'
import { nordDarkStyle } from '@uiw/codemirror-theme-nord'
import { tokyoNightStyle } from '@uiw/codemirror-theme-tokyo-night'
import { quietlightStyle } from '@uiw/codemirror-theme-quietlight'
import { solarizedLightStyle } from '@uiw/codemirror-theme-solarized'
import { tokyoNightDayStyle } from '@uiw/codemirror-theme-tokyo-night-day'
import { xcodeLightStyle } from '@uiw/codemirror-theme-xcode'
import type { EditorThemeId } from './editor-theme-options'

// YARC's default palette. Colors come from --syntax-* variables (main.css)
// so they follow light/dark mode and stay legible over the translucent,
// background-image workspace. Keywords keep the user's primary color; plain
// identifiers and brackets stay close to the text color to reduce noise.
const highlightStyle = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.moduleKeyword, t.definitionKeyword, t.self], color: 'var(--syntax-keyword)' },
  { tag: [t.string, t.special(t.string), t.regexp, t.monospace], color: 'var(--syntax-string)' },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.constant(t.variableName)], color: 'var(--syntax-number)' },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: 'var(--syntax-comment)', fontStyle: 'italic' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.function(t.definition(t.variableName)), t.macroName], color: 'var(--syntax-function)' },
  { tag: [t.typeName, t.className, t.namespace, t.standard(t.typeName)], color: 'var(--syntax-type)' },
  { tag: [t.propertyName], color: 'var(--syntax-property)' },
  { tag: [t.attributeName], color: 'var(--syntax-attribute)' },
  { tag: [t.variableName, t.definition(t.variableName)], color: 'var(--syntax-variable)' },
  { tag: [t.tagName], color: 'var(--syntax-tag)' },
  { tag: [t.heading], color: 'var(--syntax-heading)', fontWeight: '700' },
  { tag: [t.link, t.url], color: 'var(--syntax-link)', textDecoration: 'underline' },
  { tag: [t.quote], color: 'var(--syntax-comment)', fontStyle: 'italic' },
  { tag: [t.emphasis], fontStyle: 'italic' },
  { tag: [t.strong], fontWeight: '700' },
  { tag: [t.strikethrough], textDecoration: 'line-through' },
  { tag: [t.meta, t.processingInstruction, t.documentMeta, t.annotation], color: 'var(--syntax-meta)' },
  { tag: [t.operator, t.punctuation, t.separator, t.derefOperator], color: 'var(--syntax-punctuation)' },
  { tag: [t.bracket, t.squareBracket, t.paren, t.brace, t.angleBracket], color: 'var(--syntax-bracket)' },
  { tag: [t.invalid], color: 'var(--syntax-invalid)' },
])

// Import only syntax rules, never the packages' full EditorView themes.
// Token backgrounds are excluded too, so switching palettes changes text only.
const syntaxOnly = (styles: Parameters<typeof HighlightStyle.define>[0]) => HighlightStyle.define(
  styles.map(({ tag, color, fontStyle, fontWeight, textDecoration }) => ({
    tag, color, fontStyle, fontWeight, textDecoration,
  })),
)

export const editorHighlightStyles: Record<EditorThemeId, HighlightStyle> = {
  default: highlightStyle,
  'vscode-light': syntaxOnly(vscodeLightStyle),
  quietlight: syntaxOnly(quietlightStyle),
  'solarized-light': syntaxOnly(solarizedLightStyle),
  'tokyo-night-day': syntaxOnly(tokyoNightDayStyle),
  'xcode-light': syntaxOnly(xcodeLightStyle),
  'vscode-dark': syntaxOnly(vscodeDarkStyle),
  dracula: syntaxOnly(draculaDarkStyle),
  nord: syntaxOnly(nordDarkStyle),
  'tokyo-night': syntaxOnly(tokyoNightStyle),
  'github-light': syntaxOnly(githubLightStyle),
  'github-dark': syntaxOnly(githubDarkStyle),
}

const defaultEditorTheme = EditorView.theme({
  '&': {
    color: 'var(--color-text)',
    backgroundColor: 'transparent',
  },
  '.cm-content': {
    caretColor: 'var(--color-primary)',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'var(--syntax-gutter)',
    border: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 6px 0 14px',
    fontVariantNumeric: 'tabular-nums',
    transition: 'color 120ms ease',
  },
  '.cm-activeLine': { backgroundColor: 'rgba(var(--color-primary-rgb), 0.055)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--color-text)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--color-primary)', borderLeftWidth: '2px' },
  '.cm-cursor-secondary': { borderLeftColor: 'color-mix(in srgb, var(--color-primary) 62%, transparent)' },
  '.cm-selectionBackground, ::selection': {
    backgroundColor: 'rgba(var(--color-primary-rgb), 0.13)',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, &.cm-focused ::selection': {
    backgroundColor: 'rgba(var(--color-primary-rgb), 0.24)',
  },
  '.cm-selectionMatch': {
    backgroundColor: 'rgba(var(--color-primary-rgb), 0.12)',
    borderRadius: '2px',
  },
  '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
    backgroundColor: 'rgba(var(--color-primary-rgb), 0.16)',
    outline: '1px solid rgba(var(--color-primary-rgb), 0.38)',
    borderRadius: '2px',
  },
  '.cm-nonmatchingBracket, &.cm-focused .cm-nonmatchingBracket': {
    backgroundColor: 'rgba(239, 68, 68, 0.14)',
  },
  '.cm-foldPlaceholder': {
    margin: '0 3px',
    padding: '0 6px',
    borderRadius: '999px',
    backgroundColor: 'rgba(var(--color-primary-rgb), 0.1)',
    border: 'none',
    color: 'var(--color-primary)',
  },
}, { dark: false })

export const editorThemeExtension = (theme: EditorThemeId, dark = false): Extension => [
  defaultEditorTheme,
  EditorView.darkTheme.of(dark),
  syntaxHighlighting(editorHighlightStyles[theme]),
]
