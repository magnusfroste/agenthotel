import { useState, useEffect, useRef, lazy, Suspense } from 'react'
import { useParams, useNavigate, Link } from 'react-router-dom'
import { authFetch, authFetchOk } from '../lib/auth'
import { runAndFollow } from '../lib/deployOutcome'
import { formatDate, formatDateTime } from '../lib/time'
import { useToast } from './Toast'
import {
  Key, Copy, ExternalLink, Play, Square, RefreshCw, Trash2, Plus, X,
  Settings as SettingsIcon, FileText, Terminal as TerminalIcon, Save, Box, Globe, Download, Hammer, Activity,
  Zap, GitBranch, MessagesSquare, History
} from 'lucide-react'
import Deployments from './Deployments'
import { MoveOut } from './HotelTransfer'
import ModelErrors from './ModelErrors'
import CronFailing from './CronFailing'

// Lazy-load xterm only when the Console tab is opened (it's ~200KB).
const TerminalPanel = lazy(() => import('./TerminalPanel'))
import { toEnvText, mergeTextEdit, isMultiline } from '../lib/envText'

const SENSITIVE = /key|token|password|secret/i
// Values that are not named like a secret but carry them: MCP server headers,
// a compose stack's whole .env, extra env lines. Marked data-secret too.
//
// data-secret has no effect in the panel itself. It is what a screen recorder
// blurs: reel-studio's start_session(mask=["[data-secret]"]) keeps every
// marked element unreadable from the first frame, so a video of the panel can
// show any page without showing a key.
const CARRIES_SECRETS = /^(MCP_SERVERS|COMPOSE_ENV|CUSTOM_ENV)$/

const TABS = [
  { id: 'overview', label: 'Overview', icon: Box },
  { id: 'deployments', label: 'Deployments', icon: History },
  { id: 'logs', label: 'Logs', icon: FileText },
  { id: 'console', label: 'Console', icon: TerminalIcon },
  { id: 'environment', label: 'Environment', icon: SettingsIcon },
  { id: 'credentials', label: 'Credentials', icon: Key },
  { id: 'settings', label: 'Settings', icon: Globe }
]

// The agent's name, changed on its own: nothing that runs is keyed to it, so
// it saves at once, without the redeploy the settings below need.
function AgentRename({ agent, onRenamed }) {
  const toast = useToast()
  const [name, setName] = useState(agent.name)
  const [saving, setSaving] = useState(false)
  useEffect(() => setName(agent.name), [agent.name])
  const cleaned = name.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '')
  async function rename() {
    setSaving(true)
    try {
      await authFetchOk(`/api/agents/${agent.id}/rename`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: cleaned })
      })
      toast.success(`Renamed to ${cleaned}`)
      await onRenamed()
    } catch (err) { toast.error('Rename failed: ' + err.message) }
    setSaving(false)
  }
  return (
    <div style={{ marginBottom: '1.5rem' }}>
      <label style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>Name</label>
      <div style={{ display: 'flex', gap: '0.5rem', marginTop: '0.3rem' }}>
        <input type="text" value={name} onChange={(e) => setName(e.target.value)} style={{ flex: 1 }}
          onKeyDown={(e) => { if (e.key === 'Enter' && cleaned && cleaned !== agent.name) rename() }} />
        <button className="btn btn-secondary" disabled={saving || !cleaned || cleaned === agent.name} onClick={rename}>{saving ? 'Renaming…' : 'Rename'}</button>
      </div>
      <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '0.3rem' }}>
        {cleaned && cleaned !== name.trim() ? <>Saved as <code>{cleaned}</code> — lowercase letters, digits and hyphens. </> : null}
        Only what the panel shows changes; the container, data and address stay as they are, and nothing restarts.
      </div>
    </div>
  )
}

function AgentDetail() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [agent, setAgent] = useState(null)
  // Whether this agent's runtime speaks ACP, so the Chat page can talk to it.
  const [canChat, setCanChat] = useState(false)
  useEffect(() => {
    if (!agent?.runtime) return
    authFetch('/api/runtimes').then(r => r.json())
      .then(list => setCanChat(Boolean(list.find(rt => rt.id === agent.runtime)?.acp)))
      .catch(() => {})
  }, [agent?.runtime])
  const [tab, setTab] = useState('overview')
  const [logs, setLogs] = useState('')
  const [envPairs, setEnvPairs] = useState([])
  // What the editor was handed, so a save can say which keys the user removed.
  const envLoadedKeys = useRef([])
  const [envSaving, setEnvSaving] = useState(false)
  // Rows or one block of text. Rows are the default: they mask secrets, and
  // the text view shows every key in the clear.
  const [envMode, setEnvMode] = useState('rows')
  const [envText, setEnvText] = useState('')
  const [envProblems, setEnvProblems] = useState({ errors: [], warnings: [] })
  const [settings, setSettings] = useState({ domain: '', image: '', port: '' })
  const [settingsSaving, setSettingsSaving] = useState(false)
  const toast = useToast()
  const logBoxRef = useRef(null)

  useEffect(() => { fetchAgent() }, [id])
  useEffect(() => { if (tab === 'logs') fetchLogs() }, [tab, id])

  async function fetchAgent() {
    try {
      const res = await authFetch(`/api/agents/${id}`)
      const data = await res.json()
      setAgent(data)
      // Source fields live in the same config blob but are edited on the
      // Overview panel that owns them; listing them here as well meant
      // GIT_REF sat between two API keys and could be changed from either
      // place, with two different save buttons doing two different things.
      const sourceKeys = new Set((data.configFields || []).filter(f => f.group === 'source').map(f => f.key))
      const pairs = Object.entries(data.config || {})
        .filter(([k]) => !sourceKeys.has(k))
        .map(([k, v]) => ({ key: k, value: String(v) }))
      envLoadedKeys.current = pairs.map(p => p.key)
      setEnvPairs(pairs)
      setEnvText(toEnvText(pairs))
      setEnvProblems({ errors: [], warnings: [] })
      setSettings({ domain: data.domain || '', image: data.image || '', port: data.port || '' })
    } catch (err) { console.error('Failed to fetch agent:', err) }
  }

  async function fetchLogs() {
    try {
      const res = await authFetch(`/api/agents/${id}/logs?tail=300`)
      setLogs(await res.text())
    } catch (err) { console.error('Failed to fetch logs:', err) }
  }

  useEffect(() => { if (tab === 'logs' && logBoxRef.current) logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight }, [logs, tab])

  function notify(type, text) { toast[type](text) }

  async function handleAction(path, method = 'POST', body = null) {
    // A redeploy request lasts as long as the deploy; show its log while it runs.
    if (path === 'redeploy') setTab('deployments')
    const send = () => authFetchOk(`/api/agents/${id}/${path}`, {
      method,
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
    })
    if (path === 'redeploy') {
      // A proxy can cut a long redeploy off (Cloudflare: 524 after 100 s) while
      // the panel finishes it; read the result from the deployment log then.
      const listDeployments = async () =>
        (await (await authFetchOk(`/api/agents/${id}/deployments`)).json()).deployments || []
      const outcome = await runAndFollow(send, listDeployments, {
        onCutOff: () => notify('info', 'The connection was cut off, but the deploy goes on — following it in Deployments')
      })
      if (outcome.status === 'succeeded') notify('success', `${path} sent`)
      else if (outcome.status === 'unknown') notify('warning', 'Still deploying — see the Deployments tab')
      else notify('error', `${path}: ${outcome.error || outcome.status}`)
      await fetchAgent()
      fetchLogs()
      return
    }
    try {
      await send()
      notify('success', `${path} sent`)
      await fetchAgent()
    } catch (err) { notify('error', path + ': ' + err.message) }
  }

  // Template images are built once and reused, so a plain redeploy keeps
  // running whatever was built first. This is the escape hatch after editing
  // templates/<runtime>/Dockerfile.
  async function handleRebuild() {
    if (!confirm('Rebuild the template image for this runtime?\n\nPicks up edits to the runtime\'s Dockerfile and pulls a fresh base image.\n\nThis agent stops now and stays down for the several minutes the build takes. Other agents on the same runtime keep running their current image until they are redeployed.')) return
    notify('success', 'Rebuilding image — this takes a few minutes')
    await handleAction('redeploy', 'POST', { rebuild: true })
  }

  async function handleDelete() {
    if (!confirm('Delete this agent? This cannot be undone.')) return
    try { await authFetchOk(`/api/agents/${id}`, { method: 'DELETE' }); navigate('/agents') }
    catch (err) { notify('error', 'Delete failed: ' + err.message) }
  }

  const [showExportModal, setShowExportModal] = useState(false)

  async function handleExport(includeData) {
    setShowExportModal(false)
    try {
      const res = await authFetch(`/api/agents/${id}/export${includeData ? '?data=1' : ''}`)
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || 'Export failed')
      }
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${agent.name}.zip`
      a.click()
      URL.revokeObjectURL(url)
      notify('success', includeData ? 'Service export (with volume data) downloaded' : 'Service export downloaded')
    } catch (err) { notify('error', 'Export failed: ' + err.message) }
  }

  // Text back to pairs. A line that does not parse keeps you in the text view
  // with the line number, rather than dropping the variable on the way out.
  function envFromText() {
    const result = mergeTextEdit(envText, envPairs)
    setEnvProblems({ errors: result.errors, warnings: result.warnings })
    return result.errors.length ? null : result.pairs
  }

  function switchEnvMode(mode) {
    if (mode === envMode) return
    if (mode === 'text') {
      setEnvText(toEnvText(envPairs))
      setEnvProblems({ errors: [], warnings: [] })
    } else {
      const pairs = envFromText()
      if (!pairs) return
      setEnvPairs(pairs)
    }
    setEnvMode(mode)
  }

  async function saveEnv() {
    const pairs = envMode === 'text' ? envFromText() : envPairs
    if (!pairs) return
    setEnvSaving(true)
    try {
      const config = {}
      for (const p of pairs) { const k = p.key.trim(); if (k) config[k] = p.value }
      // A PUT merges, so dropping a key from the payload keeps it. Name the
      // ones that are gone, or Remove does nothing but look like it worked.
      const removeKeys = envLoadedKeys.current.filter(k => !(k in config))
      const res = await authFetch(`/api/agents/${id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ config, removeKeys })
      })
      if (!res.ok) { const e = await res.json(); throw new Error(e.error) }
      notify('success', 'Environment saved & redeployed')
      await fetchAgent()
    } catch (err) { notify('error', 'Save failed: ' + err.message) }
    finally { setEnvSaving(false) }
  }

  async function saveSettings() {
    setSettingsSaving(true)
    try {
      const res = await authFetch(`/api/agents/${id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ domain: settings.domain })
      })
      if (!res.ok) { const e = await res.json(); throw new Error(e.error) }
      notify('success', 'Settings saved & redeployed')
      await fetchAgent()
    } catch (err) { notify('error', 'Save failed: ' + err.message) }
    finally { setSettingsSaving(false) }
  }

  function copy(text) { navigator.clipboard.writeText(text); notify('success', 'Copied to clipboard') }

  if (!agent) return <div className="loading">Loading…</div>

  const appUrl = agent.domain && agent.domain.includes('.') ? `https://${agent.domain}` : null
  const credentials = getCredentials(agent)
  const running = agent.status === 'running'

  return (
    <div>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '1rem', marginBottom: '1.5rem' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <h1 style={{ margin: 0 }}>{agent.name}</h1>
            <span style={{
              padding: '0.2rem 0.6rem', borderRadius: '1rem', fontSize: '0.72rem', fontWeight: 600,
              background: running ? '#10b981'
                : agent.status === 'unhealthy' || agent.status === 'failed' ? '#ef4444'
                : agent.status === 'stopped' ? '#6b7280' : '#f59e0b',
              color: 'white', textTransform: 'uppercase', letterSpacing: '0.03em'
            }}>{agent.status}</span>
          </div>
          <div style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', marginTop: '0.3rem' }}>
            {agent.runtime} · {agent.image?.split('/').pop()}
          </div>
          {/* The reason behind the badge — this is the page an operator opens
              after seeing a red card, so the "why" belongs here in full. */}
          {agent.health && (
            <div style={{
              fontSize: '0.85rem', marginTop: '0.35rem', display: 'flex',
              alignItems: 'center', gap: '0.4rem',
              color: agent.health.startsWith('healthy') || agent.health.startsWith('stopped')
                ? 'var(--text-secondary)' : '#ef4444'
            }}>
              <Activity size={14} color="currentColor" />
              <span>{agent.health}</span>
            </div>
          )}
        </div>
        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
          {canChat && running && (
            <Link to={`/chat?agent=${agent.id}`} className="btn btn-secondary" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', textDecoration: 'none' }}>
              <MessagesSquare size={15} color="currentColor" /> Chat
            </Link>
          )}
          {appUrl && (
            <a href={appUrl} target="_blank" rel="noopener noreferrer" className="btn btn-secondary" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', textDecoration: 'none' }}>
              <ExternalLink size={15} color="currentColor" /> Open
            </a>
          )}
          {running ? (
            <button className="btn" style={{ background: '#f59e0b', color: 'white', display: 'flex', alignItems: 'center', gap: '0.4rem' }} onClick={() => handleAction('stop')}><Square size={15} color="white" /> Stop</button>
          ) : (
            <button className="btn" style={{ background: '#10b981', color: 'white', display: 'flex', alignItems: 'center', gap: '0.4rem' }} onClick={() => handleAction('start')}><Play size={15} color="white" /> Start</button>
          )}
          <button className="btn btn-primary" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }} onClick={() => handleAction('redeploy')}><RefreshCw size={15} color="white" /> Redeploy</button>
          {/* docker-app runs a prebuilt image, and compose redeploys through the
              compose plugin — neither has a template image to rebuild. */}
          {agent.runtime !== 'docker-app' && agent.runtime !== 'compose' && (
            <button className="btn btn-secondary" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }} onClick={handleRebuild} title="Rebuild the runtime's template image, then redeploy (picks up Dockerfile edits)"><Hammer size={15} color="currentColor" /> Rebuild image</button>
          )}
          <button className="btn btn-secondary" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }} onClick={() => setShowExportModal(true)} title="Download service as zip (migrate to another AgentHotel)"><Download size={15} color="currentColor" /> Export</button>
          <button className="btn btn-danger" onClick={handleDelete} title="Delete"><Trash2 size={15} color="white" /></button>
        </div>
      </div>

      {/* Tabs */}
      <div style={{ display: 'flex', gap: '0.25rem', borderBottom: '1px solid var(--border)', marginBottom: '1.5rem', overflowX: 'auto' }}>
        {TABS.map(t => {
          const Icon = t.icon
          return (
            <button key={t.id} onClick={() => setTab(t.id)} style={{
              display: 'flex', alignItems: 'center', gap: '0.4rem', padding: '0.6rem 1rem',
              background: 'none', border: 'none', borderBottom: tab === t.id ? '2px solid #3b82f6' : '2px solid transparent',
              color: tab === t.id ? 'var(--text-primary)' : 'var(--text-secondary)',
              cursor: 'pointer', fontSize: '0.875rem', fontWeight: tab === t.id ? 600 : 400, whiteSpace: 'nowrap'
            }}>
              <Icon size={15} color="currentColor" /> {t.label}
            </button>
          )
        })}
      </div>

      {/* Overview */}
      {tab === 'overview' && (
        <div>
          <ModelErrors agentId={agent.id} />
          <CronFailing summary={agent.cronFailing} />
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '1rem', marginBottom: '1.5rem' }}>
            {[
              ['Runtime', agent.runtime], ['Domain', agent.domain || '—'],
              ['Image', agent.image], ['Port', String(agent.port || '—')],
              ['Created', formatDateTime(agent.created_at)], ['Updated', formatDateTime(agent.updated_at)]
            ].map(([label, value]) => (
              <div key={label} style={{ background: 'var(--bg-secondary)', borderRadius: '0.5rem', padding: '1rem', border: '1px solid var(--border)' }}>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.35rem' }}>{label}</div>
                <div style={{ fontSize: '0.9rem', wordBreak: 'break-all', fontFamily: label === 'Image' ? 'monospace' : 'inherit' }}>{value}</div>
              </div>
            ))}
          </div>
          {appUrl && (
            <div style={{ background: 'var(--bg-secondary)', borderRadius: '0.5rem', padding: '1rem 1.25rem', border: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem', marginBottom: '1.5rem' }}>
              <div>
                <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.25rem', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Public URL</div>
                <a href={appUrl} target="_blank" rel="noopener noreferrer" style={{ color: '#60a5fa', fontFamily: 'monospace', textDecoration: 'none' }}>{appUrl}</a>
              </div>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                {agent.runtime === 'hermes' && agent.config?.HERMES_WEBAPP === 'true' && (
                  <a href={`${appUrl}/admin/`} target="_blank" rel="noopener noreferrer" className="btn btn-secondary" style={{ textDecoration: 'none', display: 'flex', alignItems: 'center', gap: '0.4rem' }}><ExternalLink size={15} color="currentColor" /> Dashboard</a>
                )}
                <a href={appUrl} target="_blank" rel="noopener noreferrer" className="btn btn-secondary" style={{ textDecoration: 'none', display: 'flex', alignItems: 'center', gap: '0.4rem' }}><ExternalLink size={15} color="currentColor" /> Open app</a>
              </div>
            </div>
          )}
          {agent.hasRuntimeImage && <AgentRuntimeVersion agentId={id} onRebuild={handleRebuild} onRedeploy={() => handleAction('redeploy', 'POST')} />}
          {agent.canSelfTest && <AgentSelfTest agentId={id} running={agent.status === 'running'} />}
          <AgentSkillhub agentId={id} onChanged={fetchAgent} />
          <AgentActions agentId={id} status={agent.status} />
          <AgentSource agent={agent} onSaved={fetchAgent} />
          <AgentStats agentId={id} />
          <AgentResources agentId={id} config={agent.config} runtime={agent.runtime} onSaved={fetchAgent} />
          <AgentIsolation agentId={id} runtime={agent.runtime} onRedeploy={() => handleAction('redeploy', 'POST')} />
          <AgentUptime agentId={id} />
        </div>
      )}

      {tab === 'deployments' && <Deployments agentId={id} rollbackable={agent.runtime === 'git-app'} />}

      {/* Logs */}
      {tab === 'logs' && (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem' }}>
            <h3 style={{ margin: 0, fontSize: '1rem' }}>Container logs</h3>
            <button className="btn btn-secondary" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }} onClick={fetchLogs}><RefreshCw size={15} color="currentColor" /> Refresh</button>
          </div>
          <pre data-secret="" ref={logBoxRef} style={{ background: '#0f172a', color: '#cbd5e1', padding: '1rem', borderRadius: '0.5rem', maxHeight: '60vh', overflow: 'auto', fontSize: '0.8rem', fontFamily: 'Menlo, monospace', margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{logs || 'No logs available'}</pre>
        </div>
      )}

      {/* Console */}
      {tab === 'console' && (
        <Suspense fallback={<div className="loading">Loading terminal…</div>}>
          <TerminalPanel agentId={id} />
        </Suspense>
      )}

      {/* Environment */}
      {tab === 'environment' && (
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem', flexWrap: 'wrap', gap: '0.5rem' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1rem' }}>Environment variables</h3>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: '0.2rem' }}>Saving redeploys the agent with the new configuration.</div>
            </div>
            <div style={{ display: 'flex', gap: '0.5rem' }}>
              <div role="group" aria-label="Edit as" style={{ display: 'flex' }}>
                {['rows', 'text'].map(m => (
                  <button key={m} className={`btn ${envMode === m ? 'btn-primary' : 'btn-secondary'}`}
                    style={{ borderRadius: m === 'rows' ? '6px 0 0 6px' : '0 6px 6px 0' }}
                    aria-pressed={envMode === m} onClick={() => switchEnvMode(m)}>{m === 'rows' ? 'Rows' : 'Text'}</button>
                ))}
              </div>
              {envMode === 'rows' && <button className="btn btn-secondary" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }} onClick={() => setEnvPairs([...envPairs, { key: '', value: '' }])}><Plus size={15} color="currentColor" /> Add</button>}
              <button className="btn btn-primary" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }} disabled={envSaving} onClick={saveEnv}><Save size={15} color="white" /> {envSaving ? 'Saving…' : 'Save & Deploy'}</button>
            </div>
          </div>
          {envMode === 'text' && (
            <div>
              <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.5rem' }}>
                One <code>KEY=value</code> per line — paste a whole <code>.env</code>. Comments, <code>export</code> and quotes are understood.
                {' '}<strong style={{ color: 'var(--accent-yellow, #f59e0b)' }}>Every value is shown in the clear, keys included</strong> — mind a shared screen.
              </div>
              <textarea
                data-secret=""
                aria-label="Environment variables as text"
                style={{ fontFamily: 'monospace', fontSize: '0.85rem', minHeight: '320px', lineHeight: 1.5, resize: 'vertical', width: '100%' }}
                spellCheck="false" autoComplete="off"
                value={envText}
                placeholder={'OPENAI_API_KEY=sk-...\nLOG_LEVEL=info'}
                onChange={(e) => { setEnvText(e.target.value); if (envProblems.errors.length) setEnvProblems({ errors: [], warnings: [] }) }} />
              {envProblems.errors.map(e => <div key={e} style={{ fontSize: '0.8rem', color: 'var(--accent-red, #ef4444)', marginTop: '0.25rem' }}>✗ {e}</div>)}
              {envProblems.warnings.map(w => <div key={w} style={{ fontSize: '0.8rem', color: 'var(--accent-yellow, #f59e0b)', marginTop: '0.25rem' }}>⚠ {w}</div>)}
              {/* Never drop what the text cannot show: these are kept as they are. */}
              {envPairs.some(p => p.key.trim() && isMultiline(p.value)) && (
                <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: '0.5rem' }}>
                  Kept unchanged, edit them in Rows — they span several lines: {envPairs.filter(p => p.key.trim() && isMultiline(p.value)).map(p => <code key={p.key} style={{ marginRight: '0.4rem' }}>{p.key}</code>)}
                </div>
              )}
            </div>
          )}
          {envMode === 'rows' && <div style={{ display: 'grid', gap: '0.5rem' }}>
            {envPairs.length === 0 && <div style={{ color: 'var(--text-secondary)', fontStyle: 'italic', padding: '1rem' }}>No environment variables.</div>}
            {envPairs.map((p, i) => (
              <div key={i} style={{ display: 'grid', gridTemplateColumns: 'minmax(140px, 1fr) 2fr auto', gap: '0.5rem', alignItems: multiline(p.value) ? 'start' : 'center' }}>
                <input style={{ fontFamily: 'monospace', fontSize: '0.85rem' }} value={p.key} placeholder="KEY" onChange={(e) => setEnvPairs(envPairs.map((x, j) => j === i ? { ...x, key: e.target.value } : x))} />
                {/* A value that is a document — a compose file, a .env of ninety
                    lines — is unreadable and uneditable in a one-line box. */}
                {multiline(p.value) ? (
                  <textarea
                    data-secret=""
                    style={{ fontFamily: 'monospace', fontSize: '0.8rem', minHeight: '260px', lineHeight: 1.5, resize: 'vertical', width: '100%' }}
                    spellCheck="false"
                    value={p.value}
                    placeholder="value"
                    onChange={(e) => setEnvPairs(envPairs.map((x, j) => j === i ? { ...x, value: e.target.value } : x))} />
                ) : (
                  <input data-secret={SENSITIVE.test(p.key) || CARRIES_SECRETS.test(p.key) ? '' : undefined} style={{ fontFamily: 'monospace', fontSize: '0.85rem' }} type={SENSITIVE.test(p.key) ? 'password' : 'text'} value={p.value} placeholder="value" onChange={(e) => setEnvPairs(envPairs.map((x, j) => j === i ? { ...x, value: e.target.value } : x))} />
                )}
                <button className="btn btn-danger" title="Remove" onClick={() => setEnvPairs(envPairs.filter((_, j) => j !== i))}><X size={15} color="white" /></button>
                {/* The runtime already says what its own fields mean. Without it
                    here, two keys a letter apart look interchangeable — and the
                    one that only signs sessions was edited as if it were the
                    login password, which stopped the guest from starting. */}
                {fieldHelp(agent, p.key) && (
                  <div style={{ gridColumn: '1 / -1', fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '-0.25rem' }}>
                    <strong style={{ color: 'var(--text-primary)', fontWeight: 600 }}>{fieldHelp(agent, p.key).label}</strong>
                    {fieldHelp(agent, p.key).description ? ` — ${fieldHelp(agent, p.key).description}` : ''}
                  </div>
                )}
                {/* A model with no provider prefix is the value that cost an
                    afternoon: hermes read glm-5.3-flash as Z.ai's and asked for a
                    key it did not need. Say so beside the value, not after the
                    agent has failed to start. */}
                {bareModel(agent, p) && (
                  <div style={{ gridColumn: '1 / -1', fontSize: '0.75rem', color: 'var(--accent-yellow, #f59e0b)', marginTop: '-0.25rem' }}>
                    ⚠ No provider prefix. Write it as provider/model — copy the exact id from Providers — or the agent may guess the wrong vendor from the name.
                  </div>
                )}
                {unknownProvider(agent, p) && (
                  <div style={{ gridColumn: '1 / -1', fontSize: '0.75rem', color: 'var(--accent-yellow, #f59e0b)', marginTop: '-0.25rem' }}>
                    ⚠ No provider named <code>{unknownProvider(agent, p).head}</code> here, so this model is not configured.
                    {unknownProvider(agent, p).providers.length > 0 && <> This agent has: {unknownProvider(agent, p).providers.map(x => <code key={x} style={{ marginRight: '0.3rem' }}>{x}</code>)}</>}
                  </div>
                )}
              </div>
            ))}
          </div>}
        </div>
      )}

      {/* Credentials */}
      {tab === 'credentials' && (
        <div>
          {credentials.length === 0 ? (
            <div style={{ color: 'var(--text-secondary)', fontStyle: 'italic', padding: '1rem' }}>No credentials for this agent.</div>
          ) : (
            <div style={{ display: 'grid', gap: '0.75rem' }}>
              {credentials.map((cred, i) => {
                const masked = SENSITIVE.test(cred.label) && cred.value.length > 8 ? '••••••' + cred.value.slice(-8) : cred.value
                return (
                  <div key={i} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: 'var(--bg-secondary)', borderRadius: '0.5rem', padding: '0.85rem 1rem', border: '1px solid var(--border)', gap: '0.75rem' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', marginBottom: '0.25rem', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{cred.label}</div>
                      <div data-secret="" style={{ fontFamily: 'monospace', fontSize: '0.85rem', wordBreak: 'break-all' }}>{masked}</div>
                    </div>
                    <button className="btn btn-secondary" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', padding: '0.35rem 0.75rem', flexShrink: 0 }} onClick={() => copy(cred.value)}><Copy size={14} color="currentColor" /> Copy</button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* Settings */}
      {tab === 'settings' && (
        <div style={{ maxWidth: '560px' }}>
          <AgentRename agent={agent} onRenamed={fetchAgent} />
          <div style={{ marginBottom: '1rem' }}>
            <label style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>Domain (subdomain or FQDN)</label>
            <input type="text" value={settings.domain} placeholder="myapp.example.com" onChange={(e) => setSettings({ ...settings, domain: e.target.value })} style={{ width: '100%', marginTop: '0.3rem' }} />
            <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '0.3rem' }}>Changing the domain provisions a new HTTPS route via Caddy.</div>
          </div>
          <div style={{ marginBottom: '1rem' }}>
            <label style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>Image</label>
            <input type="text" value={settings.image} disabled style={{ width: '100%', marginTop: '0.3rem', opacity: 0.6 }} />
          </div>
          <div style={{ marginBottom: '1.5rem' }}>
            <label style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>Port</label>
            <input type="text" value={settings.port} disabled style={{ width: '100%', marginTop: '0.3rem', opacity: 0.6 }} />
          </div>
          <button className="btn btn-primary" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }} disabled={settingsSaving} onClick={saveSettings}><Save size={15} color="white" /> {settingsSaving ? 'Saving…' : 'Save & Redeploy'}</button>
          <div style={{ marginTop: '2rem', paddingTop: '1.5rem', borderTop: '1px solid var(--border)' }}>
            <h4 style={{ margin: '0 0 0.5rem 0', color: '#f87171', fontSize: '0.9rem' }}>Danger zone</h4>
            <button className="btn btn-danger" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }} onClick={handleDelete}><Trash2 size={15} color="white" /> Delete agent</button>
          </div>
        </div>
      )}

      {showExportModal && (
        <div className="modal-overlay" onClick={() => setShowExportModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3 className="modal-title">Export service</h3>
            <p className="modal-text">
              Download <strong>{agent.name}</strong> as a zip you can import on any AgentHotel instance.
              Environment variables and API keys are included in plain text.
            </p>
            <div className="modal-actions" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
              <button className="btn btn-secondary" onClick={() => handleExport(false)}>
                Config only
              </button>
              {agent.status === 'stopped' ? (
                <button className="btn btn-primary" onClick={() => handleExport(true)}>
                  Config + volume data
                </button>
              ) : (
                <button className="btn btn-primary" disabled title="Stop the agent first" style={{ opacity: 0.5 }}>
                  Config + volume data (stop the agent first)
                </button>
              )}
            </div>
            {agent.status !== 'stopped' && (
              <p className="modal-text" style={{ marginTop: '0.75rem', marginBottom: 0, fontSize: '0.8rem' }}>
                Volume data requires a stopped agent for a consistent copy.
              </p>
            )}
            <MoveOut agent={agent} />
          </div>
        </div>
      )}
    </div>
  )
}

// Buttons a runtime declares for itself — approving a paired browser, and
// whatever the next runtime needs. The panel knows nothing about what they do;
// it renders what the template says and shows what came back.
//
// Each action may carry a read-only status command, so a button can say
// whether there is anything to do rather than making the operator click to
// find out.
function AgentActions({ agentId, status }) {
  const [actions, setActions] = useState([])
  const [busy, setBusy] = useState(null)
  const [output, setOutput] = useState(null)
  const toast = useToast()

  const load = async () => {
    try {
      const res = await authFetch(`/api/agents/${agentId}/actions`)
      if (res.ok) setActions((await res.json()).actions || [])
    } catch (e) { /* an agent mid-boot simply has nothing to report */ }
  }
  useEffect(() => { load() }, [agentId, status])

  async function run(a) {
    setBusy(a.id); setOutput(null)
    try {
      const res = await authFetch(`/api/agents/${agentId}/actions/${a.id}`, { method: 'POST' })
      const data = await res.json()
      if (!res.ok) { toast.error(data.error || 'Action failed'); return }
      setOutput({ id: a.id, text: (data.output || '').trim() || '(no output)', failed: data.exitCode !== 0 })
      if (data.exitCode === 0) toast.success(`${a.label} — done`)
      load()
    } catch (e) {
      toast.error('Action failed')
    } finally { setBusy(null) }
  }

  if (!actions.length) return null
  return (
    <div style={{ background: 'var(--bg-secondary)', borderRadius: '0.5rem', padding: '1rem 1.25rem', border: '1px solid var(--border)', marginBottom: '1.5rem' }}>
      <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.85rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
        <Zap size={14} /> Actions
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
        {actions.map(a => {
          const waiting = a.status && a.status.count > 0
          return (
            <div key={a.id} style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: '0.9rem', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  {a.label}
                  {waiting && (
                    <span style={{ fontSize: '0.72rem', fontWeight: 600, padding: '0.1rem 0.45rem', borderRadius: '999px', background: 'var(--accent-yellow)', color: '#1a1a1a' }}>
                      {a.status.count} waiting
                    </span>
                  )}
                </div>
                {a.hint && <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: '0.2rem' }}>{a.hint}</div>}
                {waiting && a.status.detail && (
                  <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', fontFamily: 'monospace', marginTop: '0.15rem' }}>{a.status.detail}</div>
                )}
              </div>
              <button
                className={waiting ? 'btn btn-primary' : 'btn btn-secondary'}
                onClick={() => run(a)}
                disabled={!a.available || busy === a.id}
                title={a.available ? '' : 'The agent is not running'}
              >
                {busy === a.id ? 'Running…' : a.label}
              </button>
            </div>
          )
        })}
      </div>
      {output && (
        <pre data-secret="" style={{ marginTop: '1rem', marginBottom: 0, padding: '0.75rem', borderRadius: '0.4rem', background: 'var(--bg-primary)', border: '1px solid var(--border)', fontSize: '0.8rem', whiteSpace: 'pre-wrap', maxHeight: '220px', overflow: 'auto', color: output.failed ? 'var(--accent-red)' : 'var(--text-primary)' }}>
          {output.text}
        </pre>
      )}
    </div>
  )
}

// Where a Git App guest comes from. The fields are editable because a branch
// or a Dockerfile name is something you change, and reading them out of the
// Environment tab as raw variables asks the operator to know which keys mean
// "source". The commit underneath is read from the checkout, so it reports
// what is running rather than what was requested.
// The dining room: this agent's seat at a SkillHub on the same panel. One
// button where there were five steps — a free key, MCP_SERVERS by hand, the
// Accept header, naming the row, a redeploy.
function AgentSkillhub({ agentId, onChanged }) {
  const toast = useToast()
  const [info, setInfo] = useState(null)
  const [busy, setBusy] = useState(null)       // 'connect' | 'disconnect' | 'keys'
  const [caretaker, setCaretaker] = useState(false)
  const [result, setResult] = useState(null)

  async function load() {
    try {
      const res = await authFetch(`/api/agents/${agentId}/skillhub`)
      if (res.ok) setInfo(await res.json())
    } catch (e) { /* the panel keeps working without this card */ }
  }
  useEffect(() => { load() }, [agentId])

  if (!info || !info.supported) return null
  const hub = info.hubs.find(h => h.id === info.connection?.hubId) || info.hubs[0]

  async function act(kind, request) {
    setBusy(kind); setResult(null)
    try {
      const res = await request()
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
      setResult({ kind, ...data })
      await load(); onChanged && onChanged()
    } catch (e) {
      toast.error(e.message)
    } finally {
      setBusy(null)
    }
  }
  const connect = () => act('connect', () => authFetch(`/api/agents/${agentId}/skillhub`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hubId: hub.id, caretaker }) }))
  const disconnect = () => act('disconnect', () => authFetch(`/api/agents/${agentId}/skillhub`, { method: 'DELETE' }))
  const makeKeys = () => act('keys', () => authFetch(`/api/skillhubs/${hub.id}/keys`, { method: 'POST' }))

  const box = { background: 'var(--bg-secondary)', borderRadius: '0.5rem', padding: '1rem 1.25rem', border: '1px solid var(--border)', marginBottom: '1.5rem' }
  const muted = { fontSize: '0.8rem', color: 'var(--text-secondary)' }
  const c = info.connection

  return (
    <div style={box}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontWeight: 600 }}>Shared memory — SkillHub</div>
          <div style={muted}>
            {!hub ? 'No SkillHub on this panel yet.'
              : c ? <>Connected to <strong>{c.hubName}</strong>{c.slot ? <> as <code>{c.slot}</code></> : ''}{c.caretaker ? ' — with the administrator door' : ''}.</>
              : hub.needsKeys ? <>{hub.name} has no agent keys yet — it was deployed before the template made them.</>
              : <>{hub.name} at {hub.domain} — {hub.free} of {hub.keys} agent keys free.</>}
          </div>
        </div>
        {hub && (c
          ? <button className="btn btn-secondary" onClick={disconnect} disabled={!!busy}>{busy === 'disconnect' ? 'Disconnecting…' : 'Disconnect'}</button>
          : hub.needsKeys
            ? <button className="btn btn-secondary" onClick={makeKeys} disabled={!!busy}>{busy === 'keys' ? 'Generating…' : 'Generate agent keys'}</button>
            : <button className="btn btn-primary" onClick={connect} disabled={!!busy || hub.free === 0}>{busy === 'connect' ? 'Connecting…' : 'Connect'}</button>)}
      </div>

      {!hub && <div style={{ ...muted, marginTop: '0.5rem' }}>Deploy SkillHub from <a href="/templates/skillhub" style={{ color: 'var(--accent-blue, #3b82f6)' }}>Templates</a> to give your agents a store they share — notes, skills and search by meaning.</div>}
      {hub?.needsKeys && !c && <div style={{ ...muted, marginTop: '0.5rem' }}>Generating them restarts {hub.name} for about a minute. Data is kept.</div>}

      {hub && !c && !hub.needsKeys && (
        <label style={{ display: 'flex', gap: '0.5rem', alignItems: 'flex-start', marginTop: '0.75rem', fontSize: '0.8rem', cursor: 'pointer' }}>
          <input type="checkbox" checked={caretaker} onChange={e => setCaretaker(e.target.checked)} style={{ width: 'auto', marginTop: '0.15rem' }} />
          <span>Make it the caretaker — also give it the administrator door: raw SQL, migrations, <strong>and every private note</strong>. One agent at most, and not one that does everyday work.</span>
        </label>
      )}

      {result?.kind === 'connect' && (
        <div style={{ marginTop: '0.75rem', padding: '0.65rem', borderRadius: '0.4rem', fontSize: '0.8rem', background: 'rgba(16,185,129,0.1)', border: '1px solid #10b981' }}>
          ✓ Connected as <code>{result.slot}</code>{result.named ? ', and named in the store' : ' — its row kept the name someone gave it'}. The agent is restarting to pick it up.
          {result.whoami && <div style={{ marginTop: '0.35rem', color: 'var(--text-secondary)' }}>SkillHub says: <em>{result.whoami}</em></div>}
          {result.whoamiError && <div style={{ marginTop: '0.35rem', color: '#f59e0b' }}>Could not confirm the key: {result.whoamiError}</div>}
        </div>
      )}
      {result?.kind === 'keys' && (
        <div style={{ ...muted, marginTop: '0.75rem' }}>{result.filled} keys generated. {hub?.name} is restarting — connect in about a minute.</div>
      )}
    </div>
  )
}

// One real turn through the agent — init, provider resolution, the model — on
// demand. The failure that cost an afternoon ("No usable credentials found for
// provider 'zai'") would have been on this screen in twenty seconds. A timer
// runs while it waits: a reasoning model can take half a minute, and a button
// that looks stuck gets pressed again.
// Which version of its runtime this agent runs, and whether a newer one is a
// redeploy or a rebuild away. One quiet line when all is current; a hint with
// the button that fixes it when not. agenthotel.example.com ran a month-old
// Hermes on every agent and nothing here said so.
function AgentRuntimeVersion({ agentId, onRebuild, onRedeploy }) {
  const [info, setInfo] = useState(null)
  useEffect(() => {
    let live = true
    authFetch(`/api/agents/${agentId}/runtime`).then(r => r.json()).then(d => { if (live) setInfo(d) }).catch(() => {})
    return () => { live = false }
  }, [agentId])
  if (!info || !info.applicable) return null

  const built = info.builtAt ? new Date(info.builtAt) : null
  const age = built ? Math.max(0, Math.round((Date.now() - built.getTime()) / 86400000)) : null
  const hint = { fontSize: '0.8rem', color: 'var(--accent-yellow, #f59e0b)', display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }
  const small = { padding: '0.2rem 0.6rem', fontSize: '0.75rem' }

  return (
    <div className="card" style={{ padding: '0.75rem 1rem', marginBottom: '1rem' }}>
      <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
        <span style={{ fontFamily: 'monospace', color: 'var(--text-primary)' }}>{info.version || info.runtime}</span>
        {age !== null && <span> · image built {age === 0 ? 'today' : age === 1 ? 'yesterday' : `${age} days ago`}</span>}
      </div>
      {info.behindPanel ? (
        <div style={{ ...hint, marginTop: '0.4rem' }}>
          The panel has a newer build of {info.runtime} than this agent runs.
          <button className="btn btn-secondary" style={small} onClick={onRedeploy}>Redeploy</button>
          <span style={{ color: 'var(--text-secondary)' }}>— about a second, sessions restart</span>
        </div>
      ) : info.upstream?.newer ? (
        <div style={{ ...hint, marginTop: '0.4rem' }}>
          A newer {info.runtime} is published upstream.
          <button className="btn btn-secondary" style={small} onClick={onRebuild}>Rebuild image</button>
          <span style={{ color: 'var(--text-secondary)' }}>— several minutes; other agents follow on their next redeploy</span>
        </div>
      ) : null}
    </div>
  )
}

function AgentSelfTest({ agentId, running }) {
  const [state, setState] = useState(null)   // null | { running, started } | result
  const [elapsed, setElapsed] = useState(0)
  const [showOutput, setShowOutput] = useState(false)

  useEffect(() => {
    if (!state?.running) return
    const t = setInterval(() => setElapsed(Math.round((Date.now() - state.started) / 1000)), 500)
    return () => clearInterval(t)
  }, [state])

  async function run() {
    setState({ running: true, started: Date.now() }); setElapsed(0); setShowOutput(false)
    try {
      const res = await authFetch(`/api/agents/${agentId}/selftest`, { method: 'POST' })
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))
      setState(data)
    } catch (e) {
      setState({ ok: false, error: e.message })
    }
  }

  const box = { background: 'var(--bg-secondary)', borderRadius: '0.5rem', padding: '1rem 1.25rem', border: '1px solid var(--border)', marginBottom: '1.5rem' }
  return (
    <div style={box}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
        <div>
          <div style={{ fontWeight: 600 }}>Test this agent</div>
          <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>Sends one message through the agent and its model, the way its own chat does.</div>
        </div>
        <button className="btn btn-primary" onClick={run} disabled={!running || state?.running}>
          {state?.running ? `Waiting for the model… ${elapsed}s` : 'Test'}
        </button>
      </div>
      {!running && <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: '0.5rem' }}>Start the agent to test it.</div>}
      {state && !state.running && (
        <div style={{ marginTop: '0.85rem', padding: '0.75rem', borderRadius: '0.4rem', fontSize: '0.85rem',
          background: state.ok ? 'rgba(16,185,129,0.1)' : 'rgba(239,68,68,0.1)',
          border: `1px solid ${state.ok ? '#10b981' : '#ef4444'}`, color: state.ok ? '#10b981' : '#ef4444' }}>
          {state.ok
            ? <>✓ The model answered in {(state.durationMs / 1000).toFixed(1)}s. Chat will work.</>
            : <>✗ {state.error}</>}
          {state.output && (
            <div style={{ marginTop: '0.5rem' }}>
              <button type="button" onClick={() => setShowOutput(v => !v)}
                style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', cursor: 'pointer', padding: 0, fontSize: '0.75rem', textDecoration: 'underline' }}>
                {showOutput ? 'Hide' : 'Show'} what the agent printed
              </button>
              {showOutput && <pre style={{ marginTop: '0.4rem', whiteSpace: 'pre-wrap', fontSize: '0.75rem', color: 'var(--text-primary)', maxHeight: '240px', overflow: 'auto' }}>{state.output}</pre>}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// Where the guest's code comes from — repository, ref, which compose file,
// which service the domain points at. Kept apart from the
// environment and it is the right split: GIT_REF is not a variable the app
// reads, it decides what the app *is*. Which fields belong here is the
// plugin's call, declared as group: 'source' on the field.
function AgentSource({ agent, onSaved }) {
  const src = agent.source || {}
  const c = agent.config || {}
  const fields = (agent.configFields || []).filter(f => f.group === 'source')
  const initial = () => Object.fromEntries(fields.map(f => [f.key, c[f.key] ?? (f.default !== undefined ? String(f.default) : '')]))
  const [form, setForm] = useState(initial)
  const [saving, setSaving] = useState(false)
  const toast = useToast()

  // The agent reloads after a save, and after a redeploy elsewhere; without
  // this the panel would keep showing what was typed before that.
  useEffect(() => { setForm(initial()) }, [agent.id, JSON.stringify(fields.map(f => c[f.key]))])

  if (fields.length === 0) return null

  const dirty = fields.some(f => (form[f.key] || '') !== (c[f.key] ?? (f.default !== undefined ? String(f.default) : '')))

  async function save() {
    setSaving(true)
    try {
      const res = await authFetch(`/api/agents/${agent.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: form })
      })
      if (!res.ok) {
        const d = await res.json().catch(() => ({}))
        toast.error(d.error || 'Could not rebuild from that source')
        return
      }
      toast.success('Rebuilt from source')
      onSaved && onSaved()
    } catch (e) {
      toast.error('Could not rebuild from that source')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div style={{ background: 'var(--bg-secondary)', borderRadius: '0.5rem', padding: '1rem 1.25rem', border: '1px solid var(--border)', marginBottom: '1.5rem' }}>
      <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.9rem', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
        <GitBranch size={14} /> Source
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '1rem' }}>
        {fields.map(f => (
          <div key={f.key}>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.3rem' }}>{f.label || f.key}</div>
            <input
              value={form[f.key] ?? ''}
              placeholder={f.placeholder || (f.default !== undefined ? String(f.default) : '')}
              onChange={e => setForm({ ...form, [f.key]: e.target.value })}
              style={{ width: '100%', fontFamily: 'monospace', fontSize: '0.85rem' }}
            />
            {f.hint && <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', marginTop: '0.25rem' }}>{f.hint}</div>}
          </div>
        ))}
      </div>

      <div style={{ marginTop: '1rem', paddingTop: '0.9rem', borderTop: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
        <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
          {src.error ? <span style={{ color: 'var(--accent-red)' }}>{src.error}</span>
            : src.commit
              ? <>Running <span style={{ fontFamily: 'monospace', color: 'var(--text-primary)' }}>{src.commit}</span>
                  {src.committedAt ? ` from ${formatDate(src.committedAt)}` : ''}
                  {src.subject ? ` — ${src.subject}` : ''}</>
              : src.checkedOut ? 'Checked out, no commit read yet' : 'Not checked out yet'}
        </div>
        <button className="btn btn-primary" onClick={save} disabled={saving || !dirty}>
          {saving ? 'Rebuilding…' : 'Save and rebuild'}
        </button>
      </div>
      <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '0.6rem' }}>
        Redeploying fetches the ref again and rebuilds, which is how new commits reach the guest.
      </div>
    </div>
  )
}

// Live container resources, refreshed every 5s while the Overview tab is
// mounted (unmounting on tab switch clears the interval).
function AgentStats({ agentId }) {
  const [stats, setStats] = useState(null)

  useEffect(() => {
    let cancelled = false
    async function fetchStats() {
      try {
        const res = await authFetch(`/api/agents/${agentId}/stats`)
        const data = await res.json()
        if (!cancelled) setStats(data)
      } catch (err) { console.error('Failed to fetch agent stats:', err) }
    }
    fetchStats()
    const interval = setInterval(() => { if (!document.hidden) fetchStats() }, 5000)
    return () => { cancelled = true; clearInterval(interval) }
  }, [agentId])

  if (!stats) return null

  return (
    <div className="stats-section">
      <h3 className="stats-section-title">Resources</h3>
      {!stats.running ? (
        <div className="stats-not-running">Agent is not running.</div>
      ) : (
        <div className="stats-grid" style={{ marginBottom: 0 }}>
          <div className="stat-item">
            <div className="stat-label">CPU</div>
            <div className="stat-value">{stats.cpu.pct}%</div>
            <div className="progress-bar">
              <div className={`progress-fill ${stats.cpu.pct > 80 ? 'high' : stats.cpu.pct > 50 ? 'medium' : 'low'}`} style={{ width: `${Math.min(stats.cpu.pct, 100)}%` }} />
            </div>
          </div>
          <div className="stat-item">
            <div className="stat-label">Memory</div>
            <div className="stat-value">{formatBytes(stats.mem.used)}</div>
            <div className="stat-subtext">of {formatBytes(stats.mem.limit)} ({stats.mem.pct}%)</div>
            <div className="progress-bar">
              <div className={`progress-fill ${stats.mem.pct > 80 ? 'high' : stats.mem.pct > 50 ? 'medium' : 'low'}`} style={{ width: `${Math.min(stats.mem.pct, 100)}%` }} />
            </div>
          </div>
          <div className="stat-item">
            <div className="stat-label">Network</div>
            <div className="stat-value">↓ {formatBytes(stats.network.rx)}</div>
            <div className="stat-subtext">↑ {formatBytes(stats.network.tx)}</div>
          </div>
          {stats.pids && stats.pids.max ? (() => {
            // Threads and processes against PIDS_LIMIT (backend lib/pidsUsage.js).
            // The bar follows the peak since start: that is what ran out on
            // magnus and enzo, while the count a moment later looked harmless.
            const top = Math.max(stats.pids.peak ?? 0, stats.pids.current)
            const pct = Math.round(top / stats.pids.max * 1000) / 10
            return (
              <div className="stat-item" title="Threads and processes, against the guest's PIDS_LIMIT. At the cap, replies fail with &quot;can't start new thread&quot;.">
                <div className="stat-label">Threads</div>
                <div className="stat-value">{stats.pids.current}</div>
                <div className="stat-subtext">
                  {stats.pids.peak != null ? `peak ${stats.pids.peak} · ` : ''}cap {stats.pids.max}
                </div>
                <div className="progress-bar">
                  <div className={`progress-fill ${pct >= 80 ? 'high' : pct > 50 ? 'medium' : 'low'}`} style={{ width: `${Math.min(pct, 100)}%` }} />
                </div>
              </div>
            )
          })() : null}
        </div>
      )}
    </div>
  )
}

// Resize an agent's CPU/RAM ceilings. Applied live via `docker update` when the
// agent is running, so a resize never costs a restart or a conversation.
function AgentResources({ agentId, config, runtime, onSaved }) {
  const toast = useToast()
  const [memoryMB, setMemoryMB] = useState(parseInt(config?.MEMORY_LIMIT_MB) || 1024)
  const [cpus, setCpus] = useState(parseFloat(config?.CPU_LIMIT) || 1)
  const [capacity, setCapacity] = useState(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    authFetch('/api/system/capacity')
      .then(r => r.json())
      .then(setCapacity)
      .catch(() => {})
  }, [])

  if (runtime === 'compose') return null

  const savedMem = parseInt(config?.MEMORY_LIMIT_MB) || 1024
  const savedCpu = parseFloat(config?.CPU_LIMIT) || 1
  const dirty = memoryMB !== savedMem || cpus !== savedCpu

  // Headroom excludes this agent's own current allocation, since we are
  // replacing it rather than adding to it.
  const maxMemMB = capacity ? capacity.memory.totalMB : 4096
  const othersMB = capacity ? Math.max(capacity.memory.allocatedToAgentsMB - savedMem, 0) : 0
  const wouldOversubscribe = capacity && (othersMB + memoryMB) > capacity.memory.totalMB

  async function save() {
    setSaving(true)
    try {
      const res = await authFetch(`/api/agents/${agentId}/resources`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memoryMB, cpus })
      })
      const data = await res.json()
      if (data.updated) {
        toast.success(data.applied === 'live'
          ? `Limits applied live — ${memoryMB} MB / ${cpus} CPU, no restart needed`
          : `Saved — ${memoryMB} MB / ${cpus} CPU, applied on next deploy`)
        onSaved?.()
      } else {
        toast.error(data.error || 'Could not update limits')
      }
    } catch (err) {
      toast.error('Could not update limits: ' + err.message)
    } finally { setSaving(false) }
  }

  return (
    <div className="stats-section">
      <h3 className="stats-section-title">Resource limits</h3>

      <div style={{ display: 'grid', gap: '1.1rem' }}>
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', marginBottom: '0.35rem' }}>
            <span>Memory</span>
            <strong>{memoryMB >= 1024 ? (memoryMB / 1024).toFixed(memoryMB % 1024 ? 1 : 0) + ' GB' : memoryMB + ' MB'}</strong>
          </div>
          <input type="range" min="256" max={maxMemMB} step="256" value={Math.min(memoryMB, maxMemMB)}
            onChange={e => setMemoryMB(parseInt(e.target.value))} style={{ width: '100%' }} />
        </div>

        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', marginBottom: '0.35rem' }}>
            <span>CPU</span>
            <strong>{cpus} {cpus === 1 ? 'core' : 'cores'}</strong>
          </div>
          <input type="range" min="0.25" max={capacity?.cpu.cores || 4} step="0.25" value={cpus}
            onChange={e => setCpus(parseFloat(e.target.value))} style={{ width: '100%' }} />
        </div>
      </div>

      {capacity && (
        <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginTop: '0.8rem' }}>
          Host has {(capacity.memory.totalMB / 1024).toFixed(1)} GB RAM and {capacity.cpu.cores} core(s).
          Other agents are allocated {othersMB} MB.
        </div>
      )}

      {wouldOversubscribe && (
        <div style={{ fontSize: '0.78rem', color: '#f59e0b', marginTop: '0.5rem' }}>
          Warning: this would allocate more memory than the host physically has. Limits are ceilings, not
          reservations, so it still runs — but if the agents all claim their limit, the kernel starts OOM-killing.
        </div>
      )}

      <button className="btn btn-primary" disabled={!dirty || saving} onClick={save} style={{ marginTop: '0.9rem' }}>
        {saving ? 'Applying…' : 'Apply limits'}
      </button>
    </div>
  )
}

// Which container runtime the guest runs under (backend lib/containerRuntime.js).
// runc shares the host kernel with every guest; gVisor (runsc) or a microVM
// runtime gives this one a kernel of its own. A container's runtime cannot
// change while it runs, so a new choice waits for the next redeploy, which
// this offers but does not start on its own.
function AgentIsolation({ agentId, runtime, onRedeploy }) {
  const toast = useToast()
  const [state, setState] = useState(null)
  const [hotel, setHotel] = useState(null)
  const [choice, setChoice] = useState('')
  const [saving, setSaving] = useState(false)

  async function load() {
    try {
      const [mine, all] = await Promise.all([
        authFetch(`/api/agents/${agentId}/container-runtime`).then(r => r.json()),
        authFetch('/api/container-runtimes').then(r => r.json()),
      ])
      if (mine.error || all.error) return
      setState(mine)
      setHotel(all)
      setChoice(mine.saved || '')
    } catch (err) { /* the section stays hidden */ }
  }

  useEffect(() => { load() }, [agentId])

  if (runtime === 'compose' || !state || !hotel) return null

  const options = hotel.runtimes || []
  const dirty = choice !== (state.saved || '')
  const label = name => {
    const r = options.find(o => o.name === name)
    return r ? `${name} — ${r.isolation.label}` : name
  }

  async function save() {
    setSaving(true)
    try {
      const res = await authFetch(`/api/agents/${agentId}/container-runtime`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runtime: choice }),
      })
      const data = await res.json()
      if (!res.ok || !data.updated) { toast.error(data.error || 'Could not save the runtime'); return }
      toast.success(`Saved: ${data.effective} on the next redeploy`)
      await load()
    } catch (err) {
      toast.error('Could not save the runtime: ' + err.message)
    } finally { setSaving(false) }
  }

  function redeploy() {
    if (!confirm(`Redeploy now to run under ${state.effective}?\n\nThe agent restarts, which ends its open conversations.`)) return
    onRedeploy?.()
  }

  return (
    <div className="stats-section">
      <h3 className="stats-section-title">Isolation</h3>
      <div style={{ fontSize: '0.85rem', marginBottom: '0.6rem' }}>
        {state.running
          ? <>Runs under <strong>{state.running}</strong>. {state.runningIsolation?.label}</>
          : <>Not running. It will run under <strong>{state.effective}</strong>.</>}
      </div>

      <div className="form-group" style={{ marginBottom: '0.6rem' }}>
        <label className="form-label" htmlFor={`isolation-${agentId}`}>Container runtime</label>
        <select id={`isolation-${agentId}`} className="form-input" value={choice} onChange={e => setChoice(e.target.value)}>
          <option value="">Hotel default ({hotel.hotelDefault})</option>
          {options.map(o => <option key={o.name} value={o.name}>{label(o.name)}</option>)}
        </select>
        <div className="form-help">
          Only runtimes registered in Docker on this host are listed. gVisor needs no KVM; a microVM runtime does.
        </div>
      </div>

      {state.pendingRedeploy && !dirty && (
        <div style={{ fontSize: '0.78rem', color: '#f59e0b', marginBottom: '0.6rem' }}>
          Saved as {state.effective}, still running under {state.running} until the next redeploy.
        </div>
      )}

      <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
        <button className="btn btn-primary" disabled={!dirty || saving} onClick={save}>
          {saving ? 'Saving…' : 'Save runtime'}
        </button>
        {state.pendingRedeploy && !dirty && (
          <button className="btn btn-secondary" onClick={redeploy}>Redeploy now</button>
        )}
      </div>
    </div>
  )
}

// Uptime summary: 24h/7d percentages, current check, and a pure-CSS bar strip
// of the last 50 checks (oldest left, newest right).
function AgentUptime({ agentId }) {
  const [uptime, setUptime] = useState(null)

  useEffect(() => {
    let cancelled = false
    async function fetchUptime() {
      try {
        const res = await authFetch(`/api/agents/${agentId}/uptime`)
        const data = await res.json()
        if (!cancelled) setUptime(data)
      } catch (err) { console.error('Failed to fetch uptime:', err) }
    }
    fetchUptime()
    const interval = setInterval(() => { if (!document.hidden) fetchUptime() }, 60000)
    return () => { cancelled = true; clearInterval(interval) }
  }, [agentId])

  if (!uptime) return null

  const pctLabel = (v) => v === null ? '—' : `${v}%`

  return (
    <div className="stats-section">
      <h3 className="stats-section-title">Uptime</h3>
      {uptime.recent.length === 0 ? (
        <div className="stats-not-running">No uptime data yet — checks run every minute for running agents with a domain.</div>
      ) : (
        <div>
          <div className="uptime-summary">
            <span>Last 24h: <span className="uptime-summary-value">{pctLabel(uptime.last24h)}</span></span>
            <span>Last 7d: <span className="uptime-summary-value">{pctLabel(uptime.last7d)}</span></span>
            {uptime.current && (
              <span>
                Current: <span className="uptime-summary-value" style={{ color: uptime.current.ok ? 'var(--accent-green)' : 'var(--accent-red)' }}>
                  {uptime.current.ok ? 'Up' : 'Down'}
                </span>
                {uptime.current.status_code != null && ` (HTTP ${uptime.current.status_code})`}
                {uptime.current.latency_ms != null && ` · ${uptime.current.latency_ms} ms`}
              </span>
            )}
          </div>
          <div className="uptime-strip" title="Last 50 checks, oldest → newest">
            {uptime.recent.map((c, i) => (
              <div
                key={i}
                className={`uptime-bar${c.ok ? '' : ' down'}`}
                title={`${formatDateTime(c.checked_at)} — ${c.ok ? 'ok' : 'down'}${c.status_code != null ? ` (HTTP ${c.status_code})` : ''}`}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function formatBytes(bytes) {
  if (!bytes) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return Math.round(bytes / Math.pow(k, i) * 100) / 100 + ' ' + sizes[i]
}

// A value worth a box of its own: anything with a line break, or long enough
// that a single line would hide most of it. COMPOSE_ENV for a Supabase stack is
// ninety lines; COMPOSE_FILE can be six hundred.
// What the runtime says about one of its own config keys, if it declared it.
const fieldHelp = (agent, key) => (agent?.configFields || []).find(f => f.key === key && (f.label || f.description))

// A value in a provider/model field that names no provider — each entry, for a
// comma-separated list of fallbacks.
const bareModel = (agent, pair) => {
  const field = (agent?.configFields || []).find(f => f.key === pair.key)
  if (!field || field.format !== 'provider/model') return false
  const parts = String(pair.value || '').split(',').map(x => x.trim()).filter(Boolean)
  return parts.length > 0 && parts.some(x => !x.includes('/'))
}

// A provider/model id whose provider this agent does not have. "autoversi/
// autoversio" — one letter short — made the panel write no model at all, and
// hermes kept running on whatever was left in its config, with nothing on the
// page to say why (2026-10-07). Mirrors plugins/hermes.js splitModel: a prefix
// counts if the agent has that provider's key or address, and an id one
// provider lists whole ("garage/…" under garageai) resolves without one.
const unknownProvider = (agent, pair) => {
  const field = (agent?.configFields || []).find(f => f.key === pair.key)
  if (!field || field.format !== 'provider/model') return null
  const c = agent.config || {}
  const have = Object.keys(c).map(k => (/^([A-Z0-9]+)_(API_KEY|BASE_URL)$/.exec(k) || [])[1]).filter(Boolean)
  const listedWhole = (id) => Object.entries(c).some(([k, v]) => /^[A-Z0-9]+_MODELS$/.test(k) &&
    String(v || '').split(',').map(x => x.trim()).includes(id))
  for (const id of String(pair.value || '').split(',').map(x => x.trim()).filter(x => x.includes('/'))) {
    const head = id.slice(0, id.indexOf('/'))
    const slug = head.replace(/[^a-zA-Z0-9]/g, '').toUpperCase()
    if (have.includes(slug) || listedWhole(id)) continue
    return { head, providers: [...new Set(have)].map(x => x.toLowerCase()).sort() }
  }
  return null
}

const multiline = (v) => typeof v === 'string' && (v.includes('\n') || v.length > 160)

function getCredentials(agent) {
  const c = agent.config || {}
  const creds = []
  // Keys a runtime rule has already turned into a credential. The generic
  // sweep below must skip them, or the Hermes login showed up twice: once as
  // "Dashboard Password" and again under its raw variable name.
  const USED = new Set()
  if (agent.runtime === 'openclaw' && c.OPENCLAW_GATEWAY_TOKEN) {
    creds.push({ label: 'Gateway Token', value: c.OPENCLAW_GATEWAY_TOKEN })
    USED.add('OPENCLAW_GATEWAY_TOKEN')
  }
  if (agent.runtime === 'hermes') {
    // Mirror the precedence in plugins/hermes.js buildEnv — reading only
    // HERMES_DASHBOARD_PASSWORD showed the default to anyone who had set
    // HERMES_DASHBOARD_BASIC_AUTH_PASSWORD, i.e. the wrong password.
    creds.push({ label: 'Dashboard Username', value: c.HERMES_DASHBOARD_BASIC_AUTH_USERNAME || 'admin' })
    creds.push({
      label: 'Dashboard Password',
      value: c.HERMES_DASHBOARD_BASIC_AUTH_PASSWORD || c.HERMES_DASHBOARD_PASSWORD || 'agenthotel'
    })
    // The secret only signs sessions; nobody types it anywhere, so it is not
    // a credential to show — it stays on the Environment tab.
    for (const k of ['HERMES_DASHBOARD_BASIC_AUTH_USERNAME', 'HERMES_DASHBOARD_BASIC_AUTH_PASSWORD', 'HERMES_DASHBOARD_PASSWORD', 'HERMES_DASHBOARD_BASIC_AUTH_SECRET']) USED.add(k)
  }
  if (agent.runtime === 'odysseus') {
    USED.add('ODYSSEUS_ADMIN_USER'); USED.add('ODYSSEUS_ADMIN_PASSWORD')
    creds.push({ label: 'Admin Username', value: c.ODYSSEUS_ADMIN_USER || 'admin' })
    if (c.ODYSSEUS_ADMIN_PASSWORD) {
      creds.push({ label: 'Admin Password', value: c.ODYSSEUS_ADMIN_PASSWORD })
    } else {
      // setup.py generates one on first boot and prints it to the container
      // log; there is nothing in the config to show.
      creds.push({ label: 'Admin Password', value: 'Generated on first boot — see the Logs tab' })
    }
  }
  // Generic guests have no runtime rule, so anything shaped like a credential
  // is shown. Before this, a Git App guest with an admin password had it sat
  // in its config with nowhere to read it — the operator had to know it was
  // there and go digging through the Environment tab.
  const KNOWN = new Set(creds.map(x => x.label))

  // A compose guest keeps every secret inside COMPOSE_ENV — one blob of
  // KEY=VALUE lines, not config keys — so this tab was empty for a stack whose
  // whole point is the keys it hands out. Read them out of the blob.
  const pairs = Object.entries(c)
  if (typeof c.COMPOSE_ENV === 'string' && c.COMPOSE_ENV.includes('=')) {
    for (const line of c.COMPOSE_ENV.split('\n')) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      const at = t.indexOf('=')
      if (at < 1) continue
      pairs.push([t.slice(0, at), t.slice(at + 1)])
    }
  }

  for (const [key, value] of pairs) {
    if (USED.has(key)) continue
    // Names that mean "this is a credential". MCP_KEY_NN is matched by prefix
    // because a stack hands one to each agent, and DASHBOARD_USERNAME comes
    // along so the password it belongs to is not shown without its user.
    if (!/(PASSWORD|_TOKEN|_SECRET|ADMIN_USER|_KEY|USERNAME)$/.test(key) && !/^MCP_KEY_/.test(key)) continue
    if (/_KEY_BASE$|^EMBEDDING_MODEL$/.test(key)) continue
    if (typeof value !== 'string' || !value) continue
    const label = key.replace(/_/g, ' ').replace(/\b\w/g, m => m.toUpperCase())
    if (KNOWN.has(label)) continue
    KNOWN.add(label)
    creds.push({ label, value })
  }
  if (c.OPENAI_API_KEY) creds.push({ label: 'OpenAI API Key', value: c.OPENAI_API_KEY })
  if (c.OPENROUTER_API_KEY) creds.push({ label: 'OpenRouter API Key', value: c.OPENROUTER_API_KEY })
  if (c.ANTHROPIC_API_KEY) creds.push({ label: 'Anthropic API Key', value: c.ANTHROPIC_API_KEY })
  return creds
}

export default AgentDetail
