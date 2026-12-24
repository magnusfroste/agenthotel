import { useState, useEffect } from 'react'
import { useNavigate, Link, useSearchParams } from 'react-router-dom'
import { authFetch } from '../lib/auth'
import { AlertTriangle, Bot, PawPrint, Layers, Container, Zap, ArrowRight, GitBranch, GitMerge } from 'lucide-react'
import { templateIcon } from '../lib/templateIcons'
import { suggestDomain } from '../lib/guestDomain'

const RUNTIME_ICON = {
  hermes: Zap,
  openclaw: PawPrint,
  odysseus: Bot,
  'docker-app': Container,
  'git-app': GitBranch,
  'git-compose': GitMerge,
  compose: Layers
}

function CreateAgent() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const [runtimes, setRuntimes] = useState([])
  const [providers, setProviders] = useState([])
  const [formData, setFormData] = useState({ name: '', runtime: '', domain: '', image: '', port: '', config: {} })
  const [quickStart, setQuickStart] = useState(true)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const [capacity, setCapacity] = useState(null)
  // The hotel's domain for guests (Domains page): the domain follows the name
  // until someone edits the domain field itself.
  const [guestDomain, setGuestDomain] = useState('')
  const [domainTouched, setDomainTouched] = useState(false)
  useEffect(() => {
    authFetch('/api/settings').then(r => r.json()).then(s => setGuestDomain(s.guest_domain || '')).catch(() => {})
  }, [])
  useEffect(() => {
    if (!guestDomain || domainTouched) return
    setFormData(prev => ({ ...prev, domain: suggestDomain(prev.name, guestDomain) }))
  }, [formData.name, guestDomain, domainTouched])

  useEffect(() => { fetchRuntimes(); fetchProviders() }, [])
  useEffect(() => {
    authFetch('/api/system/capacity').then(r => r.json()).then(setCapacity).catch(() => {})
  }, [])

  // Runtimes are plugins; data templates are recipes that deploy through one.
  // The form treats them alike — pick it, fill in its fields, deploy — so the
  // list is both, or the library's Deploy button leads to a form that does not
  // know what was clicked.
  async function fetchRuntimes() {
    try {
      const [plugins, templates] = await Promise.all([
        authFetch('/api/runtimes').then(r => r.json()),
        authFetch('/api/templates').then(r => r.json()).catch(() => [])
      ])
      const recipes = (templates || [])
        .filter(t => t.custom && t.usable)
        .map(t => ({ ...t, isTemplate: true, configFields: [] }))
      const data = [...plugins, ...recipes]
      setRuntimes(data)
      if (data.length > 0) {
        const preset = searchParams.get('runtime')
        const preselected = preset && data.some(r => r.id === preset) ? preset : data[0].id
        setFormData(prev => ({ ...prev, runtime: preselected }))
      }
    } catch (err) { console.error('Failed to fetch runtimes:', err) }
  }

  // A template's fields live on its detail endpoint, fetched when it is the one
  // selected rather than for all of them up front.
  const [templateFields, setTemplateFields] = useState({})
  useEffect(() => {
    const selected = runtimes.find(r => r.id === formData.runtime)
    if (!selected?.isTemplate || templateFields[formData.runtime]) return
    authFetch(`/api/templates/${formData.runtime}`)
      .then(r => r.json())
      .then(t => setTemplateFields(prev => ({ ...prev, [t.id || formData.runtime]: t.configFields || [] })))
      .catch(() => {})
  }, [formData.runtime, runtimes])

  async function fetchProviders() {
    try { setProviders(await (await authFetch('/api/providers')).json()) }
    catch (err) { console.error('Failed to fetch providers:', err) }
  }

  const selectedRuntimeRaw = runtimes.find(r => r.id === formData.runtime)
  const selectedRuntime = selectedRuntimeRaw?.isTemplate
    ? { ...selectedRuntimeRaw, configFields: templateFields[formData.runtime] || [] }
    : selectedRuntimeRaw
  const isCompose = formData.runtime === 'compose'
  const isTemplate = Boolean(selectedRuntimeRaw?.isTemplate)

  function handleChange(e) {
    const { name, value } = e.target
    if (name === 'domain') setDomainTouched(true)
    setFormData(prev => ({ ...prev, [name]: value }))
  }

  const renderField = (field) => (
    <div key={field.key} className="form-group">
      <label>{field.label} {field.required && '*'}</label>
      {field.type === 'textarea' ? (
        <textarea data-secret="" value={formData.config[field.key] || ''} onChange={(e) => handleConfigChange(field.key, e.target.value)} placeholder={field.default || field.placeholder || ''} required={field.required} />
      ) : field.type === 'select' ? (
        <select value={formData.config[field.key] || field.default || ''} onChange={(e) => handleConfigChange(field.key, e.target.value)} required={field.required}>
          <option value="">Select…</option>
          {field.options.map(opt => <option key={opt} value={opt}>{opt}</option>)}
        </select>
      ) : (
        <input data-secret={field.type === 'password' ? '' : undefined} type={field.type} value={formData.config[field.key] || ''} onChange={(e) => handleConfigChange(field.key, e.target.value)} placeholder={field.default || field.placeholder || ''} required={field.required} />
      )}
      {field.description && <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '0.3rem' }}>{field.description}</div>}
    </div>
  )

  function handleConfigChange(key, value) {
    setFormData(prev => ({ ...prev, config: { ...prev.config, [key]: value } }))
  }

  async function handleSubmit(e) {
    e.preventDefault()
    if (isCompose) { navigate('/compose'); return }
    setLoading(true); setError('')
    try {
      const payload = { name: formData.name, runtime: formData.runtime, domain: formData.domain || undefined, quickStart }
      if (!quickStart && !isTemplate) {
        payload.image = formData.image || undefined
        payload.port = formData.port ? parseInt(formData.port) : undefined
        payload.config = formData.config
      }
      // A template's fields are what fills its .env — never dropped because
      // Quick Start happens to be on.
      if (isTemplate) payload.config = formData.config
      if (formData.memoryLimit) {
        payload.config = { ...(payload.config || {}), MEMORY_LIMIT_MB: String(parseInt(formData.memoryLimit)) }
      }
      if (formData.cpuLimit) {
        payload.config = { ...(payload.config || {}), CPU_LIMIT: String(parseFloat(formData.cpuLimit)) }
      }
      const res = await authFetch('/api/agents', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
      })
      if (!res.ok) {
        // A first OpenClaw build takes 15-20 minutes and every proxy in between
        // gives up first, answering with an HTML error page. The agent row
        // already exists with status "creating" and the build carries on, so
        // an unparseable error body means "go watch the card", not "failed".
        let err = null
        try { err = await res.json() } catch (e) { err = null }
        if (err && err.error) throw new Error(err.error)
        navigate('/agents')
        return
      }
      navigate('/agents')
    } catch (err) {
      // Same story when the connection itself drops: the request outlived the
      // proxy, not the build.
      if (/Unexpected token|Failed to fetch|NetworkError|JSON/i.test(err.message)) { navigate('/agents'); return }
      setError(err.message)
    }
    finally { setLoading(false) }
  }

  return (
    <div>
      <h1 style={{ marginBottom: '0.3rem' }}>Create Agent</h1>
      <p style={{ color: 'var(--text-secondary)', marginBottom: '1.5rem', fontSize: '0.9rem' }}>
        Pick a runtime, name it, and deploy. For multi-container apps, use <Link to="/compose" style={{ color: '#60a5fa' }}>Deploy Compose</Link>.
      </p>

      {error && <div className="error" style={{ marginBottom: '1rem' }}>{error}</div>}

      {providers.length === 0 && (
        <div className="alert alert-warning" style={{ marginBottom: '1.5rem', display: 'flex', gap: '0.6rem', alignItems: 'flex-start' }}>
          <AlertTriangle size={20} color="#f59e0b" />
          <div>
            <strong>No providers configured</strong>
            <p style={{ margin: '0.25rem 0 0 0', fontSize: '0.875rem' }}>Agents won't be able to chat without a provider.
              <Link to="/providers" style={{ color: '#f59e0b', marginLeft: '0.25rem' }}>Add a provider first</Link>
            </p>
          </div>
        </div>
      )}

      <form onSubmit={handleSubmit} className="create-form">
        {/* Runtime picker */}
        <label style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: '0.6rem', display: 'block' }}>Runtime *</label>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: '0.75rem', marginBottom: '1.5rem' }}>
          {runtimes.map(rt => {
            // A template brings its own icon and colour from its meta.yaml;
            // every recipe used to show the same box.
            const Icon = RUNTIME_ICON[rt.id] || (rt.icon ? templateIcon(rt.icon) : Container)
            const selected = formData.runtime === rt.id
            return (
              <button key={rt.id} type="button" onClick={() => setFormData(prev => ({ ...prev, runtime: rt.id }))} style={{
                textAlign: 'left', background: selected ? 'rgba(59,130,246,0.12)' : 'var(--bg-secondary, #1e293b)',
                border: selected ? '1px solid #3b82f6' : '1px solid var(--border, #334155)', borderRadius: '0.6rem',
                padding: '1rem', cursor: 'pointer', color: 'inherit', transition: 'all 0.15s',
                // A button centres its content vertically: cards with a short
                // description had their icon and title lower than their
                // neighbours'. Top-aligned, every row lines up.
                display: 'flex', flexDirection: 'column', justifyContent: 'flex-start', alignItems: 'stretch'
              }} title={rt.description}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.5rem' }}>
                  <span style={{ width: '34px', height: '34px', borderRadius: '0.4rem', background: selected ? '#3b82f6' : (rt.color || '#334155'), display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <Icon size={18} color="white" />
                  </span>
                  {selected && <ArrowRight size={16} color="#3b82f6" />}
                </div>
                <div style={{ fontWeight: 600, fontSize: '0.95rem' }}>{rt.name}</div>
                <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginTop: '0.2rem', lineHeight: 1.35,
                  display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{rt.description}</div>
              </button>
            )
          })}
        </div>

        {isCompose && (
          <div style={{ background: 'rgba(59,130,246,0.08)', border: '1px solid #3b82f6', borderRadius: '0.5rem', padding: '0.85rem 1rem', marginBottom: '1.5rem', fontSize: '0.85rem', color: '#93c5fd' }}>
            Compose runtime deploys from a <code>docker-compose.yml</code>. You'll be taken to the Compose editor after creating. For a quick single-container app, choose a different runtime.
          </div>
        )}

        <div className="form-group">
          <label>Name *</label>
          <input type="text" name="name" value={formData.name} onChange={handleChange} placeholder="my-agent" required />
        </div>

        <div className="form-group">
          <label>Domain (optional)</label>
          <input type="text" name="domain" value={formData.domain} onChange={handleChange} placeholder={guestDomain ? suggestDomain('my-agent', guestDomain) : 'myagent.example.com'} />
          <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '0.3rem' }}>
            {guestDomain && !domainTouched
              ? <>Follows the name under {guestDomain}, the hotel's domain for guests: no DNS change needed. Edit it for a name of your own, or clear it for no public address.</>
              : <>FQDN gets automatic HTTPS via Caddy/Let's Encrypt.</>}
          </div>
        </div>

        {!isCompose && (() => {
          // A template may set its own ceilings: show those, or the form
          // promises a size the guest does not get.
          const limits = selectedRuntime?.limits
          const memMB = parseInt(formData.memoryLimit) || limits?.memoryMB || (capacity?.memory.defaultAgentMB ?? 1024)
          const cpu = parseFloat(formData.cpuLimit) || limits?.cpus || (capacity?.cpu.defaultAgentCpus ?? 1)
          const maxMemMB = capacity?.memory.totalMB || 4096
          // Limits are ceilings rather than reservations, so oversubscription is
          // allowed — but the operator should know before, not after the first
          // OOM kill.
          const oversubscribed = capacity && (capacity.memory.allocatedToAgentsMB + memMB) > capacity.memory.totalMB
          const wontFitNow = capacity && memMB > capacity.memory.availableMB

          return (
            <>
              <div className="form-group">
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <label>Memory limit</label>
                  <strong style={{ fontSize: '0.85rem' }}>{memMB >= 1024 ? (memMB / 1024).toFixed(memMB % 1024 ? 1 : 0) + ' GB' : memMB + ' MB'}</strong>
                </div>
                <input type="range" name="memoryLimit" min="256" max={maxMemMB} step="256"
                  value={Math.min(memMB, maxMemMB)} onChange={handleChange} style={{ width: '100%' }} />
                <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '0.3rem' }}>
                  Caps how much RAM this agent may use — protects the host and other agents if it runs away. Adjustable
                  later from the agent's Overview tab, applied live without a restart.
                </div>
              </div>

              <div className="form-group">
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <label>CPU limit</label>
                  <strong style={{ fontSize: '0.85rem' }}>{cpu} {cpu === 1 ? 'core' : 'cores'}</strong>
                </div>
                <input type="range" name="cpuLimit" min="0.25" max={capacity?.cpu.cores || 4} step="0.25"
                  value={cpu} onChange={handleChange} style={{ width: '100%' }} />
                <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '0.3rem' }}>
                  Caps how much CPU this agent may use, so no single agent can saturate the host. Agents always yield to
                  the panel under contention.
                </div>
              </div>

              {capacity && (
                <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginTop: '-0.5rem', marginBottom: '1rem' }}>
                  Host: {(capacity.memory.totalMB / 1024).toFixed(1)} GB RAM, {capacity.cpu.cores} core(s).
                  {' '}{capacity.agentCount} agent(s) already allocated {capacity.memory.allocatedToAgentsMB} MB.
                  {' '}{capacity.memory.availableMB} MB free right now.
                </div>
              )}

              {(oversubscribed || wontFitNow) && (
                <div style={{ background: 'rgba(245,158,11,0.08)', border: '1px solid #f59e0b', borderRadius: '0.5rem', padding: '0.75rem 1rem', marginBottom: '1.25rem', fontSize: '0.8rem', color: '#fbbf24' }}>
                  {wontFitNow
                    ? `Only ${capacity.memory.availableMB} MB is free right now — this agent asks for ${memMB} MB and may be OOM-killed as soon as it does real work.`
                    : `Agents would be allocated ${capacity.memory.allocatedToAgentsMB + memMB} MB on a ${capacity.memory.totalMB} MB host. Limits are ceilings, not reservations, so this still runs — but if they all claim their limit the kernel starts OOM-killing.`}
                </div>
              )}
            </>
          )
        })()}

        {/* A template's own fields are the point of deploying it — they are not
            an advanced option to be revealed, and Quick Start has nothing to do
            with them. */}
        {isTemplate && selectedRuntime && selectedRuntime.configFields.length > 0 && (
          <div style={{ marginBottom: '1.5rem' }}>
            {selectedRuntime.configFields.map(renderField)}
          </div>
        )}

        {!isCompose && (
          <div className="form-group" style={{ marginTop: '1.25rem', marginBottom: '1.5rem' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', cursor: 'pointer' }}>
              <input type="checkbox" checked={quickStart} onChange={(e) => setQuickStart(e.target.checked)} style={{ width: '18px', height: '18px', cursor: 'pointer' }} />
              <span style={{ fontWeight: 600 }}>Quick Start</span>
              <span style={{ fontSize: '0.875rem', color: 'var(--text-secondary, #94a3b8)' }}>— auto-inject API keys from providers</span>
            </label>
          </div>
        )}

        {!quickStart && !isCompose && !isTemplate && selectedRuntime && (
          <>
            <div className="form-group">
              <label>Image <span style={{ color: 'var(--text-secondary)', fontWeight: 400 }}>(default: {selectedRuntime.defaultImage})</span></label>
              <input type="text" name="image" value={formData.image} onChange={handleChange} placeholder={selectedRuntime.defaultImage} />
            </div>
            <div className="form-group">
              <label>Port <span style={{ color: 'var(--text-secondary)', fontWeight: 400 }}>(default: {selectedRuntime.defaultPort})</span></label>
              <input type="number" name="port" value={formData.port} onChange={handleChange} placeholder={selectedRuntime.defaultPort} />
            </div>
            {selectedRuntime.configFields.map(renderField)}
          </>
        )}

        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={loading}>{loading ? 'Creating…' : 'Create Agent'}</button>
          <button type="button" className="btn btn-secondary" onClick={() => navigate('/')}>Cancel</button>
        </div>
      </form>
    </div>
  )
}

export default CreateAgent
