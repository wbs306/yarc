const $ = id => document.getElementById(id)
const urlParams = new URLSearchParams(window.location.search)
const conversationIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const sourceLabels = { local: 'YARC 本地库', ieee: 'IEEE Xplore', semantic_scholar: 'Semantic Scholar' }
const pageSize = 10

let busy = false
let sending = false
let activeQuery = ''
let activeSource = 'local'
let currentPage = 1
let hasNext = false
let papers = []
const selected = new Map()
const selectionKey = paper => `${paper.source}:${paper.id || paper.reference}`

let hostConversationId = readHostConversationId()
let chosenConversationId = null
let explicitConversationId = null
let syncGeneration = 0
let syncTimer
let syncing = false
let sessionOptionsKey = ''
let displayedConversationId = null
let historyRevision
let nextOffset = null
let loadedReplies = 0
let loadedCitations = 0
let wantOlder = false
let manualAt = null
let detailGeneration = 0

function syncScheme() {
  const hostBg = getComputedStyle(document.documentElement).getPropertyValue('--background').trim()
  if (!hostBg) {
    delete document.documentElement.dataset.theme
    return
  }
  const probe = document.createElement('span')
  probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background)'
  document.documentElement.append(probe)
  const color = getComputedStyle(probe).color
  probe.remove()
  const nums = (color.match(/[\d.]+/g) || []).map(Number)
  if (nums.length < 3) return
  const scale = color.startsWith('color(') ? 1 : 255
  const [r, g, b] = nums.slice(0, 3).map(v => v / scale)
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
  const theme = lum < 0.5 ? 'dark' : 'light'
  if (document.documentElement.dataset.theme !== theme) document.documentElement.dataset.theme = theme
}
syncScheme()
new MutationObserver(syncScheme).observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] })
window.addEventListener('load', syncScheme)

function resolveRequestUrl(url) {
  const raw = String(url || '')
  if (!raw.startsWith('/api/')) return raw
  const pathname = window.location?.pathname || ''
  if (!pathname || pathname === '/' || pathname === '/index.html') return raw
  const baseDir = pathname.endsWith('/') ? pathname : pathname.replace(/[^/]*$/, '')
  if (!baseDir || baseDir === '/') return raw
  return `${baseDir}${raw.slice(1)}`
}

function apiFetch(url, options = {}) {
  const targetUrl = resolveRequestUrl(url)
  if (window.sidecar && typeof window.sidecar.fetch === 'function') {
    if (options.body) {
      const headers = { ...(options.headers || {}) }
      if (!('Content-Type' in headers) && !('content-type' in headers)) {
        headers['Content-Type'] = 'application/json'
      }
      return window.sidecar.fetch(targetUrl, { ...options, headers })
    }
    return window.sidecar.fetch(targetUrl, options)
  }
  const headers = new Headers(options.headers || {})
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  if (!headers.has('x-sidecar-token') && urlParams.get('token')) {
    headers.set('x-sidecar-token', urlParams.get('token'))
  }
  return fetch(targetUrl, { ...options, headers })
}

async function apiJson(url, options = {}) {
  const response = await apiFetch(url, options)
  const isResponse = response && typeof response.json === 'function'
  const data = isResponse ? await response.json().catch(() => ({})) : (response ?? {})
  const ok = isResponse ? response.ok : !data?.error
  const status = isResponse ? response.status : (ok ? 200 : 500)
  if (!ok) {
    const code = data?.error?.code
    const rawMessage = data?.error?.message || `HTTP ${status}`
    const error = new Error(mapErrorMessage(code, rawMessage, status))
    error.status = status
    error.code = code
    if (code === 'CONFIG_REQUIRED' || code === 'INVALID_ORIGIN' || code === 'UNAUTHORIZED' || status === 401) {
      $('config-details').open = true
      setStatus('config-status', error.message, 'error')
    }
    throw error
  }
  return data
}

function mapErrorMessage(code, fallback, status) {
  if (code === 'CONFIG_REQUIRED') return '请先在下方「YARC 连接设置」填写 YARC 连接令牌。'
  if (code === 'INVALID_ORIGIN') return 'YARC 地址无效，请使用 HTTPS 地址或本机回环 HTTP 地址。'
  if (code === 'UNAUTHORIZED' || status === 401) return 'YARC 连接令牌无效或未授权，请在下方重新设置。'
  if (code === 'EXTERNAL_SEARCH_DISABLED') return 'YARC 服务端配置已关闭外部搜索，仍可查询本地文献库。'
  if (code === 'READER_NOT_CONNECTED') return '没有连上的 YARC 窗口。请打开或刷新原有的 YARC 窗口，再点一次。'
  if (code === 'PDF_TICKET_EXPIRED') return 'PDF 打开凭据已过期，请重新点击这条引用。'
  return fallback
}

function setStatus(id, text, state = '') {
  const element = $(id)
  element.textContent = text
  element.setAttribute('data-state', state)
}

function setCount(id, count) {
  const badge = $(id)
  badge.textContent = String(count)
  badge.hidden = count === 0
}

function readHostConversationId() {
  const raw = window.sidecar?.conversationId || urlParams.get('conversationId') || ''
  return typeof raw === 'string' && conversationIdPattern.test(raw.trim()) ? raw.trim().toLowerCase() : null
}

const tabs = [[$('tab-citations'), $('cited-panel')], [$('tab-search'), $('library-panel')]]
let activeTab = 0
function switchTab(index, focus = false) {
  if (activeTab !== index) syncGeneration++
  activeTab = index
  queueCitationSync(0)
  for (const [i, [tab, panel]] of tabs.entries()) {
    const active = i === index
    tab.setAttribute('aria-selected', String(active))
    tab.tabIndex = active ? 0 : -1
    panel.hidden = !active
  }
  if (focus) tabs[index][0].focus()
}
for (const [i, [tab]] of tabs.entries()) {
  tab.addEventListener('click', () => switchTab(i))
  tab.addEventListener('keydown', event => {
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
      : event.key === 'ArrowRight' ? (i + 1) % tabs.length
      : event.key === 'ArrowLeft' ? (i + tabs.length - 1) % tabs.length : null
    if (next === null) return
    event.preventDefault()
    switchTab(next, true)
  })
}

function controls() {
  $('submit').disabled = busy
  $('send-papers').disabled = sending || selected.size === 0
  $('clear').disabled = sending || selected.size === 0
  $('previous').disabled = busy || currentPage < 2
  $('next').disabled = busy || !hasNext
}

function render() {
  $('results').replaceChildren()
  for (const paper of papers) {
    const item = document.createElement('li')
    item.className = 'result-card'
    const label = document.createElement('label')
    label.className = 'result-label'
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    const key = selectionKey(paper)
    checkbox.checked = selected.has(key)
    checkbox.addEventListener('change', () => {
      if (checkbox.checked && selected.size >= 8) {
        checkbox.checked = false
        setStatus('status', '一次最多选择 8 篇论文。', 'error')
        return
      }
      if (checkbox.checked) selected.set(key, paper)
      else selected.delete(key)
      render()
      $('results').querySelectorAll('input')[papers.indexOf(paper)]?.focus()
    })
    const copy = document.createElement('span')
    copy.className = 'paper-copy'
    const name = document.createElement('span')
    name.className = 'paper-name'
    name.textContent = paper.title
    const details = document.createElement('small')
    details.className = 'paper-meta'
    details.textContent = [sourceLabels[paper.source], ...(paper.authors || []).slice(0, 3), paper.year].filter(Boolean).join(' · ')
    copy.append(name, details)
    label.append(checkbox, copy)
    item.append(label)
    $('results').append(item)
  }
  $('selected').replaceChildren()
  for (const paper of selected.values()) {
    const item = document.createElement('li')
    item.className = 'selected-row'
    const copy = document.createElement('span')
    copy.className = 'paper-copy'
    const name = document.createElement('span')
    name.className = 'paper-name'
    name.textContent = paper.title
    const source = document.createElement('small')
    source.className = 'paper-meta'
    source.textContent = sourceLabels[paper.source]
    copy.append(name, source)
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'subtle'
    remove.textContent = '移除'
    remove.setAttribute('aria-label', `移除 ${paper.title}`)
    remove.addEventListener('click', () => { selected.delete(selectionKey(paper)); render() })
    item.append(copy, remove)
    $('selected').append(item)
  }
  setCount('tab-selected-count', selected.size)
  $('selected-count').textContent = `${selected.size} / 8`
  $('selection-empty').hidden = selected.size > 0
  controls()
}

async function load(source, query, page) {
  if (busy) return
  const sourceLabel = sourceLabels[source]
  if (source !== 'local' && !query) {
    setStatus('status', `请先输入 ${sourceLabel} 搜索关键词。`, 'error')
    return
  }
  busy = true
  activeSource = source
  activeQuery = query
  currentPage = page
  controls()
  setStatus('status', `正在查询 ${sourceLabel}…`, 'busy')
  try {
    const data = await apiJson('/api/search', {
      method: 'POST',
      body: JSON.stringify({ source, query, page, limit: pageSize }),
    })
    papers = Array.isArray(data.papers) ? data.papers : []
    hasNext = page < 20 && data.total > page * pageSize
    setStatus('status', papers.length ? `${sourceLabel} · 第 ${page} 页 · 本页 ${papers.length} 篇` : `${sourceLabel}：没有匹配的论文。`)
  } catch (error) {
    papers = []
    hasNext = false
    setStatus('status', error.code === 'EXTERNAL_LOOKUP_FAILED'
      ? `${sourceLabel} 查询失败，请检查 YARC 到该平台的网络连通性和访问权限，或稍后重试。`
      : error.message, 'error')
  } finally {
    busy = false
    render()
  }
}

$('search').addEventListener('submit', event => {
  event.preventDefault()
  load($('source').value, $('query').value.trim(), 1)
})
$('previous').addEventListener('click', () => load(activeSource, activeQuery, currentPage - 1))
$('next').addEventListener('click', () => load(activeSource, activeQuery, currentPage + 1))

async function sendSelectedPapers() {
  if (sending || selected.size === 0) return
  const targetId = readHostConversationId() || chosenConversationId || explicitConversationId || ''
  if (!conversationIdPattern.test(targetId)) {
    setStatus('send-status', '当前无法识别对话 ID，请先在 Antigravity 中打开一个对话。', 'error')
    return
  }
  const attachedPapers = [...selected.values()].map(({ source, id, title, authors, year, abstract, abstractTruncated, abstractLookup, citationMarkdown }) => ({
    source, title, authors, year, abstract, abstractTruncated, citationMarkdown,
    ...(source === 'local' ? { paperId: id } : abstractLookup ? { abstractLookup } : {}),
  }))
  const prompt = $('send-prompt').value.trim()
  sending = true
  controls()
  setStatus('send-status', `正在发送 ${attachedPapers.length} 篇论文到当前对话…`, 'busy')
  try {
    await apiJson('/api/send-papers', {
      method: 'POST',
      body: JSON.stringify({ conversationId: targetId, papers: attachedPapers, ...(prompt ? { prompt } : {}) }),
    })
    $('send-prompt').value = ''
    setStatus('send-status', `已将 ${attachedPapers.length} 篇论文发送到当前对话。`, 'success')
  } catch (error) {
    setStatus('send-status', `发送失败：${error.message}`, 'error')
  } finally {
    sending = false
    controls()
  }
}
$('send-papers').addEventListener('click', sendSelectedPapers)
$('clear').addEventListener('click', () => {
  selected.clear()
  setStatus('send-status', '已清空所选论文。')
  render()
})

function renderPaperDetails(paper, revision) {
  const area = $('citation-details')
  area.replaceChildren()
  const card = document.createElement('article')
  card.className = 'paper-detail'
  const source = document.createElement('span')
  source.className = 'badge'
  source.textContent = sourceLabels[paper.source]
  const title = document.createElement('h3')
  title.textContent = paper.title
  const facts = document.createElement('small')
  facts.textContent = [...paper.authors, paper.year, paper.venue, paper.doi && `DOI: ${paper.doi}`].filter(Boolean).join(' · ')
  const abstractLabel = document.createElement('div')
  abstractLabel.className = 'abstract-label'
  abstractLabel.textContent = '摘要'
  const abstract = document.createElement('p')
  abstract.className = 'abstract'
  abstract.textContent = paper.abstract || '没有可显示的摘要。'
  card.append(source, title, facts, abstractLabel, abstract)
  area.append(card)
  area.scrollIntoView?.({ block: 'nearest' })
  if (!paper.pdfTicket) {
    const hint = document.createElement('small')
    hint.textContent = '暂无可在 YARC 阅读的 PDF。'
    card.append(hint)
    return
  }
  const read = document.createElement('button')
  read.type = 'button'
  read.className = 'primary'
  read.textContent = '阅读 PDF'
  read.addEventListener('click', async () => {
    read.disabled = true
    setStatus('open-status', '正在发送到 YARC 窗口…', 'busy')
    try {
      const result = await apiJson('/api/open-pdf', {
        method: 'POST',
        body: JSON.stringify({ ticket: paper.pdfTicket }),
      })
      if (!result.delivered) throw new Error('未收到 YARC 的确认。')
      if (detailGeneration === revision) setStatus('open-status', '已发送到打开的 YARC 窗口。', 'success')
    } catch (error) {
      if (detailGeneration === revision) setStatus('open-status', error.message, 'error')
    } finally {
      read.disabled = false
    }
  })
  card.append(read)
}

async function showCitation(citation) {
  const revision = ++detailGeneration
  const area = $('citation-details')
  area.replaceChildren()
  setStatus('open-status', '正在从 YARC 查询论文信息…', 'busy')
  try {
    const result = await apiJson('/api/resolve-reference', {
      method: 'POST',
      body: JSON.stringify(citation),
    })
    if (detailGeneration !== revision) return
    setStatus('open-status', '')
    if (result.status === 'resolved' && result.paper) renderPaperDetails(result.paper, revision)
    else if (result.candidates?.length) {
      setStatus('open-status', '匹配不唯一，请选择一篇论文。')
      for (const paper of result.candidates) {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'candidate'
        button.textContent = [paper.title, paper.authors[0], paper.year, sourceLabels[paper.source]].filter(Boolean).join(' · ')
        button.addEventListener('click', () => { setStatus('open-status', ''); renderPaperDetails(paper, revision) })
        area.append(button)
      }
    } else setStatus('open-status', '没有找到匹配的论文。')
  } catch (error) {
    if (detailGeneration === revision) setStatus('open-status', error.message, 'error')
  }
}

function clearCitationDisplay() {
  detailGeneration++
  $('citations').replaceChildren()
  $('citation-details').replaceChildren()
  setStatus('open-status', '')
  setCount('tab-citation-count', 0)
  $('more-replies').hidden = true
}

function appendCitations(list, citations) {
  for (const citation of citations) {
    const item = document.createElement('li')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'citation-link'
    const title = document.createElement('span')
    title.textContent = citation.title
    const identifier = document.createElement('small')
    identifier.textContent = citation.reference
    button.append(title, identifier)
    button.addEventListener('click', () => showCitation(citation))
    item.append(button)
    list.append(item)
  }
}

function renderHistoryPage(data, append) {
  if (!append) {
    clearCitationDisplay()
    loadedReplies = 0
    loadedCitations = 0
  }
  for (const group of data.groups) {
    const item = document.createElement('li')
    item.className = 'reply-group'
    const heading = document.createElement('div')
    heading.className = 'reply-heading'
    const title = document.createElement('h3')
    title.textContent = `第 ${group.replyNumber} 条回复`
    const count = document.createElement('span')
    count.className = 'badge'
    count.textContent = `${group.citations.length} 条引用`
    heading.append(title, count)
    item.append(heading)
    if (group.citations.length) {
      const list = document.createElement('ol')
      list.className = 'paper-list'
      appendCitations(list, group.citations)
      item.append(list)
    } else {
      const empty = document.createElement('small')
      empty.textContent = '没有可识别的论文引用。'
      item.append(empty)
    }
    $('citations').append(item)
    loadedReplies++
    loadedCitations += group.citations.length
  }
  setCount('tab-citation-count', loadedCitations)
  $('more-replies').hidden = nextOffset === null
  setStatus('citation-status', data.total ? `已显示 ${loadedReplies} / ${data.total} 条回复，较新的在前。` : '这段对话没有可识别的完整回复。')
}

function displaySessions(sessions) {
  const picker = $('citation-session')
  $('citation-session-field').hidden = sessions.length < 2
  const key = sessions.map(session => `${session.id}:${session.updatedAt}`).join(';')
  if (key !== sessionOptionsKey) {
    sessionOptionsKey = key
    picker.replaceChildren()
    const blank = document.createElement('option')
    blank.value = ''
    blank.textContent = '选择要查看的对话'
    picker.append(blank)
    for (const session of sessions) {
      const option = document.createElement('option')
      option.value = session.id
      const time = new Date(session.updatedAt).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      option.textContent = `${session.workspace || '对话'} · ${time} · ${session.id.slice(0, 8)}`
      picker.append(option)
    }
  }
  picker.value = chosenConversationId || ''
}

function queueCitationSync(delay) {
  clearTimeout(syncTimer)
  if (activeTab === 0) syncTimer = setTimeout(pollCitations, delay)
}

function resetHistory(message) {
  displayedConversationId = null
  historyRevision = undefined
  nextOffset = null
  loadedReplies = 0
  loadedCitations = 0
  wantOlder = false
  if (manualAt !== null) return
  clearCitationDisplay()
  setStatus('citation-status', message)
}

function reloadSelectedHistory(message) {
  manualAt = null
  syncGeneration++
  resetHistory(message)
  queueCitationSync(0)
}

async function pollCitations() {
  if (syncing || activeTab !== 0) return
  if (document.visibilityState === 'hidden') { queueCitationSync(1500); return }
  const latestHostId = readHostConversationId()
  if (latestHostId !== hostConversationId) {
    hostConversationId = latestHostId
    chosenConversationId = null
    explicitConversationId = null
    $('history-back').hidden = true
    syncGeneration++
    resetHistory(hostConversationId ? '正在读取当前对话的引用…' : '正在检查可用对话…')
  }
  const generation = syncGeneration
  let delay = 1500
  syncing = true
  try {
    let id = explicitConversationId || hostConversationId
    if (!id) {
      const data = await apiJson('/api/citations/sessions')
      if (generation !== syncGeneration) return
      const sessions = Array.isArray(data.sessions) ? data.sessions : []
      if (!sessions.some(session => session.id === chosenConversationId)) chosenConversationId = null
      displaySessions(sessions)
      id = chosenConversationId || (sessions.length === 1 ? sessions[0].id : null)
      if (!id) {
        const multiple = sessions.length > 1
        setStatus('sync-badge', multiple ? '多个对话' : '未选择', 'waiting')
        setStatus('sync-status', multiple ? '请选择要查看的对话。' : '没有可自动识别的对话，可在下方输入已保存对话的会话 ID。')
        resetHistory('选择对话后可直接读取已有回复。')
        return
      }
    } else $('citation-session-field').hidden = true
    if (displayedConversationId !== id) {
      if (displayedConversationId) manualAt = null
      resetHistory('正在读取这段对话的历史…')
      displayedConversationId = id
    }
    const append = wantOlder && nextOffset !== null
    wantOlder = false
    const params = new URLSearchParams({ conversationId: id })
    if (append) params.set('offset', String(nextOffset))
    if (historyRevision) params.set('revision', historyRevision)
    const data = await apiJson(`/api/citations/history?${params.toString()}`)
    if (generation !== syncGeneration) return
    if (data.status === 'changed') {
      historyRevision = undefined
      delay = 500
      return
    }
    if (data.status === 'missing' || data.status === 'unavailable') {
      setStatus('sync-badge', '不可用', 'error')
      setStatus('sync-status', '找不到或无法读取这段对话的本地记录。请确认会话 ID，或使用手动提取。', 'error')
      resetHistory('暂无可查看的回复。')
      return
    }
    setStatus('sync-badge', '历史已读取', 'success')
    setStatus('sync-status', !explicitConversationId && hostConversationId ? '正在显示当前对话的历史引用。' : `正在显示对话 ${id.slice(0, 8)} 的历史引用。`)
    if (data.status === 'unchanged') return
    if (data.status !== 'ready' || !Array.isArray(data.groups)) throw new Error('历史引用响应格式不正确。')
    historyRevision = data.revision
    if (manualAt !== null && data.updatedAt <= manualAt) return
    manualAt = null
    nextOffset = data.nextOffset ?? null
    renderHistoryPage(data, append)
  } catch (error) {
    if (generation !== syncGeneration) return
    setStatus('sync-badge', '读取失败', 'error')
    setStatus('sync-status', `暂时无法读取对话历史：${error.message}`, 'error')
  } finally {
    syncing = false
    $('more-replies').disabled = false
    queueCitationSync(generation !== syncGeneration || wantOlder ? 0 : delay)
  }
}

$('citation-session').addEventListener('change', () => {
  chosenConversationId = $('citation-session').value || null
  reloadSelectedHistory('正在加载所选对话的历史引用…')
})
$('history-lookup').addEventListener('submit', event => {
  event.preventDefault()
  const id = $('history-id').value.trim().toLowerCase()
  if (!conversationIdPattern.test(id)) {
    setStatus('sync-status', '请输入完整的 Antigravity 会话 UUID。', 'error')
    return
  }
  explicitConversationId = id
  $('history-back').hidden = false
  reloadSelectedHistory('正在读取指定对话的历史引用…')
})
$('history-back').addEventListener('click', () => {
  explicitConversationId = null
  $('history-back').hidden = true
  reloadSelectedHistory('正在读取当前对话的引用…')
})
$('more-replies').addEventListener('click', () => {
  if (nextOffset === null) return
  wantOlder = true
  $('more-replies').disabled = true
  queueCitationSync(0)
})
$('extract').addEventListener('click', () => {
  manualAt = Date.now()
  const citations = parseCitations($('answer').value)
  wantOlder = false
  nextOffset = null
  clearCitationDisplay()
  appendCitations($('citations'), citations)
  setCount('tab-citation-count', citations.length)
  setStatus('citation-status', citations.length ? `手动提取了 ${citations.length} 条引用。` : '没有可识别的论文引用。')
})

function applyPublicConfig(config) {
  $('config-origin').value = config.origin || 'http://127.0.0.1:3000'
  $('config-token').value = ''
  if (config.source === 'saved') {
    setStatus('config-badge', '已保存', 'success')
    $('config-token').placeholder = '已保存令牌（留空则保持不变）'
    $('config-clear-token').hidden = false
  } else if (config.source === 'mcp') {
    setStatus('config-badge', '已同步 MCP', 'success')
    $('config-token').placeholder = '已自动复用 MCP 连接令牌（可在此输入新令牌覆盖）'
    $('config-clear-token').hidden = true
    setStatus('config-status', '已自动复用 YARC MCP 的地址与连接令牌，无需重复配置。', 'success')
  } else if (config.source === 'env') {
    setStatus('config-badge', '环境变量', 'success')
    $('config-token').placeholder = '已从环境变量读取（可在此输入新令牌覆盖）'
    $('config-clear-token').hidden = true
  } else {
    setStatus('config-badge', '未配置', 'waiting')
    $('config-token').placeholder = '输入服务端 ANTIGRAVITY_YARC_TOKEN（至少 32 字符）'
    $('config-clear-token').hidden = true
  }
}

async function loadConfig() {
  try {
    const config = await apiJson('/api/config')
    applyPublicConfig(config)
  } catch (error) {
    setStatus('config-badge', '读取失败', 'error')
    setStatus('config-status', `无法读取设置：${error.message}`, 'error')
  }
}

$('config-form').addEventListener('submit', async event => {
  event.preventDefault()
  const origin = $('config-origin').value.trim()
  const token = $('config-token').value.trim()
  $('config-save').disabled = true
  setStatus('config-status', '正在保存设置…', 'busy')
  try {
    const config = await apiJson('/api/config', {
      method: 'POST',
      body: JSON.stringify({ origin, ...(token ? { token } : {}) }),
    })
    applyPublicConfig(config)
    setStatus('config-status', config.configured ? 'YARC 连接设置已保存。' : '已保存地址；如需使用检索、详情或打开 PDF，请填写连接令牌。', config.configured ? 'success' : '')
  } catch (error) {
    setStatus('config-status', `保存失败：${error.message}`, 'error')
  } finally {
    $('config-save').disabled = false
  }
})

$('config-clear-token').addEventListener('click', async () => {
  $('config-clear-token').disabled = true
  try {
    const config = await apiJson('/api/config', {
      method: 'POST',
      body: JSON.stringify({ clearToken: true }),
    })
    applyPublicConfig(config)
    if (config.source === 'mcp') {
      setStatus('config-status', '已清除手动覆盖的令牌，继续使用 MCP 同步连接。', 'success')
    } else {
      setStatus('config-status', '已清除保存的令牌。', '')
    }
  } catch (error) {
    setStatus('config-status', `清除失败：${error.message}`, 'error')
  } finally {
    $('config-clear-token').disabled = false
  }
})

if (window.sidecar && typeof window.sidecar.onWorkspaceChange === 'function') {
  window.sidecar.onWorkspaceChange(() => queueCitationSync(0))
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') queueCitationSync(0)
})

try {
  render()
  loadConfig()
  queueCitationSync(0)
} catch (error) {
  setStatus('config-badge', '初始化失败', 'error')
  setStatus('config-status', `面板初始化失败：${error?.message || '未知错误'}`, 'error')
}
