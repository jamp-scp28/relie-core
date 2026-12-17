/**
 * Cockpit header region. Includes the project-aware goal switcher.
 * `ctx` carries the app-scope pieces it needs (store, DOM regions, actions); main.mjs builds it.
 *
 * @param {object} st  store state
 * @param {{ doc, openConfigModalFor, openOmnibar, openPalette, regions, savePrefs, store, toggleRightPanel, selectGoal, goalAction }} ctx
 */
import { renderSelector } from './selector.mjs';
import { h, mount } from '../../lib/h.mjs';
import { goalTitle, svgIcon } from './shared.mjs';

export function renderHeader(st, ctx) {
  const { doc, openConfigModalFor, openOmnibar, openPalette, regions, savePrefs, store, toggleRightPanel } = ctx;

  const goals = st.goals.filter(g => g.kind !== 'group');
  const selected = goals.find(g => g.id === st.selectedGoalId);
  const waiting = new Set(st.approvals.map(a => a.sessionId));
  const approvalGoals = new Set(st.sessions.filter(s => waiting.has(s.id)).map(s => s.goalId));
  const count = st.approvals.length;
  if (doc) doc.title = (count ? '(' + count + ') ' : '') + 'Relie' + (selected ? ' — #' + selected.id + ' ' + goalTitle(selected) : '');
  const button = (title, onClick, ...content) => h('button', { type:'button', title, 'aria-label':title, onClick }, content);
  const glyph = path => h('svg', { width:17,height:17,viewBox:'0 0 24 24', fill:'none', stroke:'currentColor','stroke-width':1.7,'stroke-linecap':'round','stroke-linejoin':'round' }, h('path',{ d:path }));
  const toggleList = () => store.setState({leftOpen:!st.leftOpen});
  const logo = h('img',{class:'brand-logo',src:'./icons/app-badge.svg',alt:'',width:40,height:40,draggable:false});
  mount(regions.header,h('div',{class:'command'},
    h('div',{class:'tools'},
      button('Projects and sessions (Ctrl+B)',toggleList,glyph('M3 5h18v14H3z M9 5v14'),'Workspace'),
      button('Jump (Ctrl+P)',()=>openPalette(),svgIcon('search',16),h('kbd',null,'Ctrl P')),
      h('span',{class:st.connected?'online':'offline',title:st.sessions.length+' sessions'},st.connected?'Live':'Offline')),
    h('button',{class:'beacon',title:'New goal or session (Ctrl+K)',onClick:()=>openOmnibar()},logo,'Relie',h('kbd',null,'Ctrl K')),
    h('div',{class:'tools app-header-controls'},
      button('Toggle theme',()=>{store.setState({theme:st.theme==='navy'?'beige':'navy'});savePrefs()},st.theme==='navy'?'☼':'☾'),
      h('button',{'data-action':'open-config',title:'Workspace configuration (Ctrl+,)',onClick:()=>openConfigModalFor()},glyph('M3 7h4m4 0h10M3 17h10m4 0h4M7 4h4v6H7zM13 14h4v6h-4z')),
      button('Toggle outputs (Ctrl+.)',toggleRightPanel,glyph('M3 5h18v14H3z M15 5v14'),st.rightOpen?'Hide outputs':'Outputs')),
    st.error && h('button',{class:'error-note',onClick:()=>store.setState({error:null})},String(st.error).slice(0,100)+' ×')));
  renderSelector(st, ctx, goals, selected, approvalGoals);
}
