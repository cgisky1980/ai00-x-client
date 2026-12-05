import { useEffect, useRef, useState } from 'react'
import { aiApi } from '@/infrastructure/api/service-api/AIApi'

export function IslandChat({ visible }: { visible: boolean }) {
  const [draft, setDraft] = useState('')
  const [messages, setMessages] = useState<{ role: string; text: string }[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => { if (visible) input.current?.focus() }, [visible])
  useEffect(() => { if (visible) end.current?.scrollIntoView({ block: 'nearest' }) }, [messages, visible])
  if (!visible) return null
  return <section className="island-chat">
    <div role="log">{messages.map((m, i) => <p key={i}><strong>{m.role}</strong> {m.text}</p>)}{busy && <p>思考中…</p>}{error && <p role="alert">{error}</p>}<div ref={end} /></div>
    <form onSubmit={async event => {
      event.preventDefault()
      if (busy || !draft.trim()) return
      const next = [...messages, { role: '你', text: draft.trim() }]
      setMessages(next); setDraft(''); setBusy(true); setError('')
      try {
        const reply = await aiApi.completeOnce({ userPrompt: next.map(m => m.role + '：' + m.text).join('\n') })
        setMessages([...next, { role: 'AI', text: reply.text }])
      } catch (e) { setError(String(e)); setMessages(messages); setDraft(next[next.length - 1].text) }
      finally { setBusy(false) }
    }}><input ref={input} aria-label="AI 对话消息" placeholder="想聊点什么？" value={draft} disabled={busy} onChange={e => setDraft(e.target.value)} /><button disabled={busy || !draft.trim()}>发送</button></form>
  </section>
}
