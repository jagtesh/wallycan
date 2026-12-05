// Memory view: see, edit, add and delete what the agent remembers.
import { h, toast, download } from './dom.js';
import { S, listMemories, saveMemory, deleteMemory, getMemory, skillSlug, formatMemory, MEMORY_TYPES } from './state.js';

const TYPE_HELP = {
  user: 'Who you are, standing preferences',
  feedback: 'Corrections and confirmed ways of working',
  project: 'Ongoing work and goals',
  reference: 'Where things live',
};

export async function renderMemory(view) {
  const mems = await listMemories();
  view.replaceChildren(h('div', { class: 'page' },
    h('p', { class: 'muted' }, 'What the agent has chosen to remember about you and how you like things done. It reads this at the start of every chat. Everything here is yours to edit or delete, and it never leaves this browser except as part of the prompt sent to your model.'),
    !S.settings.memory && h('p', { class: 'notice' }, 'Memory is turned off in Settings → Agent, so the agent cannot see or change these.'),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: () => edit(view, null) }, 'Add memory'),
      h('button', { disabled: !mems.length, onclick: () => download('wallycan-memory.md', mems.map(formatMemory).join('\n'), 'text/markdown') }, 'Export all')),
    !mems.length && h('p', { class: 'muted' }, 'Nothing remembered yet. Tell the agent “remember that…”, or add something yourself.'),
    MEMORY_TYPES.filter((t) => mems.some((m) => m.type === t)).map((t) => [
      h('h3', { class: 'group' }, t, h('span', { class: 'muted small' }, ` — ${TYPE_HELP[t]}`)),
      mems.filter((m) => m.type === t).map((m) => h('div', { class: 'card clickable', onclick: () => edit(view, m) },
        h('div', { class: 'card-head' }, h('b', null, m.name), h('span', { class: 'muted small push' }, m.updated)),
        h('div', { class: 'small muted' }, m.description),
        h('div', { class: 'small clamp3' }, m.content))),
    ])));
}

function edit(view, mem) {
  const isNew = !mem;
  const m = mem || { name: '', type: 'user', description: '', content: '' };
  const name = h('input', { type: 'text', value: m.name, placeholder: 'tab-grouping-preferences', readOnly: !isNew });
  const type = h('select', null, MEMORY_TYPES.map((t) => h('option', { value: t }, `${t} — ${TYPE_HELP[t]}`)));
  type.value = m.type;
  const description = h('input', { type: 'text', value: m.description, placeholder: 'One line: what this is about' });
  const content = h('textarea', { rows: 10, value: m.content, placeholder: 'The fact itself, in plain words.' });
  const back = () => renderMemory(view);

  view.replaceChildren(h('div', { class: 'page' },
    h('div', { class: 'row' }, h('button', { class: 'link', onclick: back }, '← Memory')),
    h('label', null, 'Name', name),
    h('label', null, 'Type', type),
    h('label', null, 'Description', description),
    h('label', null, 'Memory', content),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: async () => {
        try {
          if (isNew && await getMemory(name.value)) throw new Error(`A memory named ${skillSlug(name.value)} already exists`);
          await saveMemory({ name: name.value, type: type.value, description: description.value, content: content.value });
          toast('Memory saved');
          back();
        } catch (e) { toast(e.message, 'error'); }
      } }, 'Save'),
      !isNew && h('button', { class: 'danger', onclick: async () => {
        if (!confirm(`Forget “${m.name}”?`)) return;
        await deleteMemory(m.name);
        back();
      } }, 'Delete'))));
}
