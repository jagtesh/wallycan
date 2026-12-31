// Memory view: see, edit, add and delete what the agent remembers.
import { h, toast, download, empty } from './dom.js';
import { icon } from './icons.js';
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
    h('p', { class: 'muted intro' }, 'You can edit or delete these notes. When memory is on, WallyCan sends them to your model at the start of a run. For large collections it sends an index and reads notes as needed.'),
    !S.settings.memory && h('p', { class: 'notice' }, 'Memory is off in Settings → Agent. New runs skip the memory prompt and memory tools. Saved notes and past chats remain on this device.'),
    h('div', { class: 'row actions' },
      h('button', { class: 'primary', onclick: () => edit(view, null) }, icon('plus'), 'Add memory'),
      h('button', { disabled: !mems.length, onclick: () => download('wallycan-memory.md', mems.map(formatMemory).join('\n'), 'text/markdown') }, 'Export all')),
    !mems.length && empty('memory', 'Nothing remembered yet', 'Tell the agent “remember that…”, or add a note yourself.', 'Remember that I prefer short answers'),
    MEMORY_TYPES.filter((t) => mems.some((m) => m.type === t)).map((t) => [
      h('h3', { class: 'group' }, t, h('span', { class: 'muted small' }, TYPE_HELP[t])),
      mems.filter((m) => m.type === t).map((m) => h('div', { class: 'card clickable', onclick: () => edit(view, m) },
        h('div', { class: 'card-head' }, h('button', { class: 'copen' }, m.name), h('span', { class: 'muted small push' }, m.updated)),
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
    h('div', { class: 'row' }, h('button', { class: 'back', onclick: back }, icon('back'), 'Memory')),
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
