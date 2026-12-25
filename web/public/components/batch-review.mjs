import { h } from '../lib/h.mjs';
import { renderMarkdown, renderInline } from '../lib/markdown.mjs';

export function rich(text, cls = '', inline = false) {
  return h(inline ? 'span' : 'div', {
    class: 'batch-prose ' + cls,
    html: inline ? renderInline(String(text)) : renderMarkdown(String(text), { hideProtocolTags: false }),
  });
}

export function notice(title, message) {
  return h('section', { class: 'batch-notice', role: 'alert' },
    h('strong', null, title),
    ...String(message).split(/, (?=\[(?:U|R)\d+\]|T\d+ )/).map(line => rich(line)));
}

function disclosure(label, key, open, ...content) {
  return h('details', {
    class: 'batch-inspect', open: open.has(key),
    onToggle: ev => ev.target.open ? open.add(key) : open.delete(key),
  }, h('summary', null, label), ...content);
}

export function reviewScope(snapshot, items, open) {
  const risk = snapshot?.plan?.match(/<risks[^>]*>([\s\S]*?)<\/risks>/i)?.[1]?.trim();
  const exclusions = snapshot?.plan?.split(/\r?\n/).filter(line => /^\s*\[U\d+\] UNRELATED/.test(line));
  const rows = items.flatMap(item => item.split(/\s+(?=\[R\d+\]\s)/).filter(Boolean));
  if (rows.every(row => /^\[R\d+\]/.test(row))) {
    rows.sort((a,b) => parseInt(a.slice(2),10) - parseInt(b.slice(2),10));
  }
  return h('div', { class: 'batch-scope' },
    snapshot?.error ? notice('Plan needs revision before launch', snapshot.error) : null,
    snapshot?.request ? disclosure('Original requests and decisions', 'source', open,
      h('div', {class:'batch-source'}, snapshot.request.split('\n').map(line=>{
        const prefix = 'Prior questions (reference only) ';
        if (!line.startsWith(prefix)) return line;
        try {
          return JSON.parse(line.slice(prefix.length)).map(q => [q.text, ...(q.options || []).map((v,i)=> (i+1) + '. ' + v)].join('\n')).join('\n');
        } catch { return line; }
      }).join('\n'))) : null,
    ...rows.map((item, i) => {
      const id = item.match(/^\s*(?:\*\*)?\[(R\d+)\]/)?.[1];
      const checks = id ? snapshot?.checks?.filter(check => check.refs.includes('[' + id + ']')) : null;
      const label = id ? item.replace(/^\s*(?:\*\*\[R\d+\]\*\*|\[R\d+\])\s*/, '') : item;
      return h('div', {class:'batch-result'},
        h('span', {class:'batch-result-id'}, id || String(i+1).padStart(2,'0')),
        h('div', {class:'batch-result-content'}, rich(label),
          checks?.length ? disclosure(checks.length + (checks.length === 1 ? ' verification' : ' verifications'), 'result'+i, open,
            ...checks.map(check => rich('**' + check.id + '** ' + check.title + '\n\n' + check.verification))) : null));
    }),
    risk || exclusions?.length ? disclosure('Risks and exclusions · ' + ((exclusions?.length || 0) + (risk?.split(/\r?\n/).filter(Boolean).length || 0)), 'risks', open,
      h('div', {class:'batch-cautions'},
      ...[...(exclusions || []), ...(risk?.split(/\r?\n/) || [])].filter(Boolean).map(line => rich(line)))) : null,
    snapshot?.plan ? disclosure('Full plan', 'plan', open, rich(snapshot.plan.replace(/<\/?(?:reply|tldr|bullets|details|comparison|risks)\b[^>]*>/gi, '\n'))) : null);
}

export function approval(payload, repo, onLaunch, busy) {
  const auto = payload.autonomy === 'auto';
  const landing = payload.finish === 'stack' ? 'push stacked PRs' : payload.finish === 'pr' ? 'push and open a PR' : 'merge locally';
  return h('section', { class:'batch-confirm', tabindex:'-1' },
    h('strong', null, 'Confirm ' + payload.tasks.length + ' tasks · ' + (repo.name || payload.repo || 'Repository detected at launch') + (repo.branch ? ' / ' + repo.branch : '')),
    h('p', null, 'Up to ' + payload.maxConcurrency + ' concurrent tasks' + (payload.goalId ? ' · Goal #' + payload.goalId : '')),
    h('p', null, auto ? 'Automatic · After acceptance, Relie can ' + landing + ' without another prompt.' : 'Manual · Work stops for your review before landing.'),
    h('div', {class:'batch-assignments'}, ...payload.tasks.map(t =>
      h('div', null, rich('W' + t.wave + '  ' + t.title, '', true), h('strong', null, (t.engine || 'Default agent') + ' / ' + (t.model || 'default model'))))),
    h('button', {type:'button', class:'batch-approval-btn', disabled:busy, onClick:onLaunch}, busy ? 'Launching…' : 'Approve & launch'));
}
