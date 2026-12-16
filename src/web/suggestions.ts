// "Suggested fixes" cards, shared by the Report and Runs pages. Copy buttons only: nothing is applied from here.
import type {Suggestion} from '../sources/suggest.ts';
import {esc} from './util.ts';

export async function renderSuggestions(el: HTMLElement, source: 'claude' | 'otel') {
  const list: Suggestion[] | null = await fetch(`/api/suggestions?source=${source}`).then(r => r.ok ? r.json() : null).catch(() => null);
  if (!list) { el.innerHTML = '<div class="empty">Could not load suggestions.</div>'; return; }
  if (!list.length) { el.innerHTML = '<div class="empty">Nothing to suggest yet. Suggestions appear once there is enough history to back them.</div>'; return; }
  el.innerHTML = list.map((s, i) => `
    <article class="sugg">
      <h3>${esc(s.title)} <span class="muted">· ${esc(s.scope)}</span></h3>
      <p><b>Seen:</b> ${esc(s.evidence)}</p>
      <p><b>Fix:</b> ${esc(s.fix)} <span class="muted">${esc(s.why)}</span></p>
      <div class="snip"><div class="snip-head"><span>${esc(s.snippet.label)}</span><button class="btn" data-copy="${i}">Copy</button></div><pre>${esc(s.snippet.text)}</pre></div>
    </article>`).join('');
  el.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-copy]'); if (!b) return;
    void navigator.clipboard.writeText(list[+b.dataset.copy!].snippet.text).then(() => { b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1500); });
  });
}
