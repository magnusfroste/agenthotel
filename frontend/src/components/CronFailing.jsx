import { AlertTriangle } from 'lucide-react'
import { formatDateTime } from '../lib/time'

// Scheduled jobs inside the guest that keep failing (backend lib/cronHealth.js).
// magnus's Morning briefing was blocked before every one of its 25 runs and
// nothing showed it; this box is where it would have been. Shown only when
// there are some.
export default function CronFailing({ summary }) {
  if (!summary || !summary.count) return null
  const jobs = summary.jobs || []
  return (
    <div style={{
      border: '1px solid #f59e0b', borderRadius: '0.5rem', padding: '0.9rem 1rem',
      marginBottom: '1.5rem', background: 'rgba(245, 158, 11, 0.06)'
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 600, marginBottom: '0.35rem' }}>
        <AlertTriangle size={16} color="#f59e0b" />
        {summary.count === 1 ? '1 scheduled job keeps failing' : `${summary.count} scheduled jobs keep failing`}
      </div>
      <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: '0.5rem' }}>
        The agent itself is up; these jobs are not getting through. Fix them inside the agent
        (<code>hermes -p &lt;profile&gt; cron edit &lt;id&gt;</code>) or pause them.
      </div>
      {jobs.map(j => (
        <div key={j.key} style={{ fontSize: '0.85rem', padding: '0.35rem 0', borderTop: '1px solid var(--border)' }}>
          <div>
            <strong>{j.name}</strong>
            <span style={{ color: 'var(--text-secondary)' }}>
              {' '}· {j.status}{j.streak ? `, ${j.streak} in a row` : ''} · profile {j.profile} · id <code>{j.id}</code>
              {j.at ? ` · last ${formatDateTime(j.at)}` : ''}
            </span>
          </div>
          {j.error && <div style={{ color: 'var(--text-secondary)', marginTop: '0.15rem' }}>{j.error}</div>}
        </div>
      ))}
      {summary.count > jobs.length && (
        <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginTop: '0.35rem' }}>
          and {summary.count - jobs.length} more
        </div>
      )}
    </div>
  )
}
