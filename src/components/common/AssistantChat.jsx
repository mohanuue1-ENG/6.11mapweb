import React, { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Bot, Send, X, ArrowRight, Loader2 } from 'lucide-react';
import { api, errorMessage } from '../../services/api';

const KEY = 'assistant-chat';
const MAX_KEPT = 30;

// Only **bold** is understood; everything else is plain text (so nothing the server sends can become markup).
const MAP_LINK = /(https:\/\/www\.google\.com\/maps\?q=-?[0-9.]+,-?[0-9.]+)/g;
function Plain({ text }) {
  // Only a Google Maps position link is made pressable; any other text stays plain text.
  return (
    <>
      {String(text).split(MAP_LINK).map((p, i) =>
        i % 2 === 1 ? (
          <a key={i} href={p} target="_blank" rel="noopener noreferrer" className="underline text-brand-green break-all">
            Open in Google Maps
          </a>
        ) : (
          <React.Fragment key={i}>{p.replace(/Map: $/, '')}</React.Fragment>
        ),
      )}
    </>
  );
}
function Rich({ text }) {
  const parts = String(text).split(/(\*\*[^*]+\*\*)/g);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith('**') && p.endsWith('**') ? <strong key={i}>{p.slice(2, -2)}</strong> : <Plain key={i} text={p} />,
      )}
    </>
  );
}

function load() {
  try {
    const raw = sessionStorage.getItem(KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.slice(-MAX_KEPT) : [];
  } catch {
    return [];
  }
}

// The free dashboard helper: how to do things, and where the trucks are. It talks to /assistant (no AI service, no cost).
export default function AssistantChat() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState(load);
  const [suggestions, setSuggestions] = useState([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const endRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    try {
      sessionStorage.setItem(KEY, JSON.stringify(messages.slice(-MAX_KEPT)));
    } catch {
      /* storage can be blocked: the chat still works */
    }
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [messages, open, busy]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const ask = async (question) => {
    const q = question.trim();
    if (!q || busy) return;
    setText('');
    setMessages((m) => [...m, { from: 'me', text: q }]);
    setBusy(true);
    try {
      const r = await api('/assistant', { method: 'POST', body: { message: q } });
      setMessages((m) => [...m, { from: 'bot', text: r.reply, link: r.link, action: r.action ? { ...r.action, state: 'ready' } : undefined }]);
      setSuggestions(r.suggestions || []);
    } catch (err) {
      setMessages((m) => [...m, { from: 'bot', text: errorMessage(err, 'Something went wrong. Please try again.') }]);
    } finally {
      setBusy(false);
    }
  };

  // The assistant proposed to message a driver. Nothing is sent until the person clicks Send.
  const decide = async (index, cancel) => {
    const action = messages[index]?.action;
    if (!action || action.state !== 'ready') return;
    const mark = (state) => setMessages((m) => m.map((x, i) => (i === index ? { ...x, action: { ...x.action, state } } : x)));
    mark('working');
    try {
      const r = await api('/assistant/confirm', { method: 'POST', body: { actionId: action.id, cancel: cancel || undefined } });
      mark('done');
      if (cancel) {
        setMessages((m) => [...m, { from: 'bot', text: 'Cancelled. Nothing was sent.' }]);
      } else {
        const parts = [r.emailSent ? `an email to ${r.emailTo}` : null, r.pushSent ? 'a notification to their phone' : null].filter(Boolean);
        const text = parts.length
          ? `${r.assigned ? `Load #${r.loadNumber} is now assigned to ${r.driverName}. ` : ''}Sent ${parts.join(' and ')} for ${r.driverName}.`
          : `Nothing could be delivered to ${r.driverName}: email is not set up and the phone has no notifications on. Please call them.`;
        setMessages((m) => [...m, { from: 'bot', text }]);
      }
    } catch (err) {
      mark('done');
      setMessages((m) => [...m, { from: 'bot', text: errorMessage(err, 'That did not work. Please ask me again.') }]);
    }
  };

  const go = (to) => {
    setOpen(false);
    navigate(to);
  };

  return (
    <>
      {!open && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Open assistant"
          className="no-3d fixed bottom-4 right-4 z-40 h-12 w-12 rounded-full bg-brand-green text-[#052E16] shadow-lg hover:bg-brand-green-hover flex items-center justify-center"
        >
          <Bot className="w-6 h-6" aria-hidden="true" />
        </button>
      )}

      {open && (
        <section
          role="dialog"
          aria-label="Assistant"
          className="no-3d fixed z-50 bottom-4 right-4 left-4 sm:left-auto sm:w-[22rem] max-h-[75vh] flex flex-col rounded-2xl border border-line bg-surface shadow-2xl overflow-hidden"
        >
          <header className="flex items-center gap-2 px-4 py-3 border-b border-line">
            <Bot className="w-5 h-5 text-brand-green" aria-hidden="true" />
            <div className="flex-1 min-w-0">
              <p className="font-semibold leading-tight">Assistant</p>
              <p className="text-xs text-mute">Dashboard help &amp; truck tracking</p>
            </div>
            <button type="button" onClick={() => setOpen(false)} aria-label="Close assistant" className="h-8 w-8 rounded-lg hover:bg-line/50 flex items-center justify-center">
              <X className="w-4 h-4" />
            </button>
          </header>

          <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3 text-sm" aria-live="polite">
            {messages.length === 0 && (
              <p className="text-mute">
                Hi! Ask me, for example:
                <br />
                <em>"where is truck 5?"</em>
                <br />
                <em>"where did Hodan go today?"</em>
                <br />
                <em>"make a report for the last 7 days"</em>
                <br />
                <em>"ask Hodan to turn on location"</em>
                <br />
                <em>"send load 1234 to Hodan"</em>
                <br />
                <em>"how do I add a truck?"</em>
              </p>
            )}
            {messages.map((m, i) => (
              <div key={i} className={m.from === 'me' ? 'flex justify-end' : 'flex justify-start'}>
                <div className={`max-w-[85%] whitespace-pre-line rounded-2xl px-3 py-2 ${m.from === 'me' ? 'bg-brand-green text-[#052E16]' : 'bg-line/40'}`}>
                  <Rich text={m.text} />
                  {m.action && m.action.state !== 'done' && (
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        onClick={() => decide(i, false)}
                        disabled={m.action.state !== 'ready'}
                        className="h-8 px-3 rounded-lg bg-brand-green text-[#052E16] text-xs font-semibold disabled:opacity-60"
                      >
                        {m.action.state === 'working' ? 'Working…' : m.action.button || 'Send'}
                      </button>
                      <button
                        type="button"
                        onClick={() => decide(i, true)}
                        disabled={m.action.state !== 'ready'}
                        className="h-8 px-3 rounded-lg border border-line text-xs font-semibold disabled:opacity-60"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                  {m.link && (
                    <button
                      type="button"
                      onClick={() => go(m.link.to)}
                      className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-brand-green hover:underline"
                    >
                      {m.link.label} <ArrowRight className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>
            ))}
            {busy && (
              <div className="flex items-center gap-2 text-mute">
                <Loader2 className="w-4 h-4 animate-spin" /> …
              </div>
            )}
            <div ref={endRef} />
          </div>

          {suggestions.length > 0 && (
            <div className="px-4 pb-2 flex flex-wrap gap-2">
              {suggestions.map((s) => (
                <button key={s} type="button" onClick={() => ask(s)} disabled={busy} className="text-xs rounded-full border border-line px-3 py-1 hover:bg-line/40 disabled:opacity-60">
                  {s}
                </button>
              ))}
            </div>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              ask(text);
            }}
            className="flex items-center gap-2 border-t border-line p-3"
          >
            <input
              ref={inputRef}
              value={text}
              onChange={(e) => setText(e.target.value)}
              maxLength={300}
              placeholder="Ask a question…"
              aria-label="Your question"
              className="flex-1 h-10 rounded-lg border border-line bg-transparent px-3 text-sm"
            />
            <button type="submit" disabled={busy || !text.trim()} aria-label="Send" className="h-10 w-10 rounded-lg bg-brand-green text-[#052E16] flex items-center justify-center disabled:opacity-50">
              <Send className="w-4 h-4" />
            </button>
          </form>
        </section>
      )}
    </>
  );
}
