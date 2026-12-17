import { h } from '../../lib/h.mjs';
import { activeStepIndex } from '../loop-panel.mjs';
import { icon } from '../../lib/sidebar-icons.mjs';

export function loopTracker(loop, steps) {
  if (!steps.length) return null;
  const current = steps.findIndex(s=>['running','in_progress'].includes(s.status));
  const active = current<0 ? activeStepIndex(steps) : current;
  const completed = steps.filter(s=>['done','skipped'].includes(s.status)).length;
  const panel = h('div',{class:'step-pop',popover:'auto'});
  const caption = h('strong',null);
  const status = h('small',null);
  const summary = h('span',null);
  const preview = i => {
    const s = steps[i];
    caption.textContent = s ? s.title : 'Loop complete';
    status.textContent = s ? 'Step '+(i+1)+' of '+steps.length+' · '+s.status.replaceAll('_',' ') : completed+' steps';
    summary.textContent = s?.summary || s?.prompt || '';
  };
  preview(active);
  const open = i=>{
    panel.showPopover();
    panel.children[Math.max(0,i)]?.scrollIntoView({block:'nearest'});
  };
  const markers = steps.map((s,i)=>{
    const label = (i+1)+'. '+s.title+' · '+s.status;
    panel.appendChild(h('div',{class:['check-row',s.status,i===active?'now':'']},
      h('b',null,s.status==='done'?'✓':i+1),
      h('div',null,h('strong',null,s.title),h('small',null,s.status.replaceAll('_',' ')),
        s.summary?h('p',null,s.summary):null)));
    return h('button',{class:['segment',s.status,i===active?'now':''],
      'aria-label':label,onMouseenter:()=>preview(i),onFocus:()=>preview(i),
      onBlur:()=>preview(active),onClick:()=>open(i)});
  });
  return h('div',{class:'tracker'},
    h('button',{class:'loop-name',title:'View loop checklist',onClick:()=>open(active)},
      h('b',null,'↻'),h('span',null,h('small',null,'Loop · '+completed+'/'+steps.length+' done'),h('strong',null,loop.name))),
    h('div',{class:'meter',onMouseleave:()=>preview(active)},markers),
    h('div',{class:'loop-current'},status,caption,summary),
    h('button',{class:'show-steps',title:'View all steps','aria-label':'View all steps',onClick:()=>open(active)},icon('list',{size:17})),
    panel);
}
