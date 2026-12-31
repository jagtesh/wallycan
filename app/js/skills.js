// Skills view: browse, edit, import and export the procedures the agent has saved.
import { h, toast, download, pickFile, fmtTime, empty } from './dom.js';
import { icon } from './icons.js';
import { listSkills, saveSkill, deleteSkill, getSkill, skillSlug } from './state.js';

export async function renderSkills(view) {
  const skills = await listSkills();
  const again = () => renderSkills(view);

  const importSkills = async () => {
    const f = await pickFile('.json,application/json');
    if (!f) return;
    try {
      const j = JSON.parse(await f.text());
      const arr = Array.isArray(j) ? j : j.skills || [j];
      let n = 0;
      for (const s of arr) if (s?.name) { await saveSkill(s); n++; }
      toast(`Imported ${n} skill${n === 1 ? '' : 's'}`);
      again();
    } catch (e) { toast(`Import failed: ${e.message}`, 'error'); }
  };

  view.replaceChildren(h('div', { class: 'page' },
    h('p', { class: 'muted intro' }, 'Skills are procedures the agent saved after working out a repeatable task. They are stored locally and offered to the agent at the start of every run. You can write your own too.'),
    h('div', { class: 'row actions' },
      h('button', { class: 'primary', onclick: () => edit(view, null) }, icon('plus'), 'New skill'),
      h('button', { onclick: importSkills }, 'Import'),
      h('button', { disabled: !skills.length, onclick: () => download('wallycan-skills.json', JSON.stringify({ skills }, null, 2), 'application/json') }, 'Export all')),
    !skills.length && empty('skill', 'No skills yet', 'Ask the agent to do something repeatable, then have it save the steps.', 'Save those steps as a skill'),
    skills.map((s) => h('div', { class: 'card clickable', onclick: () => edit(view, s) },
      h('div', { class: 'card-head' },
        h('span', { class: 'c-icon' }, icon(s.code ? 'skill' : 'page')),
        h('button', { class: 'copen' }, s.name),
        s.code && h('span', { class: 'badge' }, 'runnable')),
      h('div', { class: 'small muted clamp' }, s.description),
      h('div', { class: 'meta' }, `${s.runs ? `${s.runs} run${s.runs === 1 ? '' : 's'}` : 'Not run yet'} · updated ${fmtTime(s.updatedAt)}`)))));
}

function edit(view, skill) {
  const isNew = !skill;
  const s = skill || { name: '', description: '', instructions: '', code: '' };
  const name = h('input', { type: 'text', value: s.name, placeholder: 'group-tabs-by-topic', readOnly: !isNew });
  const description = h('input', { type: 'text', value: s.description, placeholder: 'One line: what it does and when to use it' });
  const instructions = h('textarea', { rows: 8, value: s.instructions || '', placeholder: 'Markdown: when to use, steps, pitfalls…' });
  const code = h('textarea', { rows: 12, class: 'mono', spellcheck: false, value: s.code || '', placeholder: '// Optional. Body of an async function, same scope as browser_js.\n// const tabs = await chrome.tabs.query({});\n// return tabs.length;' });
  const back = () => renderSkills(view);

  view.replaceChildren(h('div', { class: 'page' },
    h('div', { class: 'row' }, h('button', { class: 'back', onclick: back }, icon('back'), 'Skills')),
    h('label', null, 'Name', name),
    h('label', null, 'Description', description),
    h('label', null, 'Instructions', instructions),
    h('label', null, 'Code (optional, run with skill_run)', code),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: async () => {
        try {
          if (isNew && await getSkill(name.value)) throw new Error(`A skill named ${skillSlug(name.value)} already exists`);
          await saveSkill({ name: name.value, description: description.value, instructions: instructions.value, code: code.value });
          toast('Skill saved');
          back();
        } catch (e) { toast(e.message, 'error'); }
      } }, 'Save'),
      !isNew && h('button', { onclick: () => download(`${s.name}.skill.json`, JSON.stringify(s, null, 2), 'application/json') }, 'Export'),
      !isNew && h('button', { class: 'danger', onclick: async () => {
        if (!confirm(`Delete skill “${s.name}”?`)) return;
        await deleteSkill(s.name);
        back();
      } }, 'Delete'))));
}
