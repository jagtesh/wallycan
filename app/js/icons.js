// Line icons drawn on a 24px grid. They follow the text colour and carry no label of their own:
// put the name on the control (text, .sr or aria-label).
const PATHS = {
  menu: 'M4 7h16M4 12h16M4 17h10',
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  up: 'M12 19V5M6 11l6-6 6 6',
  down: 'M12 5v14M6 13l6 6 6-6',
  back: 'M19 12H5M11 6l-6 6 6 6',
  chevron: 'M9 6l6 6-6 6',
  external: 'M14 5h5v5M19 5l-8 8M18 14v4a1 1 0 01-1 1H6a1 1 0 01-1-1V7a1 1 0 011-1h4',
  stop: 'M7.5 7.5h9v9h-9z',
  pause: 'M9 6v12M15 6v12',
  play: 'M8 5.5v13l10.5-6.5z',
  retry: 'M19 12a7 7 0 11-2.1-5M19 4v4h-4',
  search: 'M11 4.5a6.5 6.5 0 100 13 6.5 6.5 0 000-13zM16 16l4 4',
  trash: 'M5 7h14M10 4h4M7 7l1 12h8l1-12M10.5 11v4.5M13.5 11v4.5',
  copy: 'M9 9h10v10H9zM15 9V5H5v10h4',
  settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5a2 2 0 100 4 2 2 0 000-4zM9 15a2 2 0 100 4 2 2 0 000-4z',
  key: 'M8.5 11.5a4 4 0 100 8 4 4 0 000-8zM11.5 12.5L19 5M15.5 8.5L18 11',
  model: 'M7 7h10v10H7zM10 3.5V7M14 3.5V7M10 17v3.5M14 17v3.5M3.5 10H7M3.5 14H7M17 10h3.5M17 14h3.5',
  alert: 'M12 4.5L21 19.5H3zM12 10v4M12 16.8v.2',
  hand: 'M12 3.5l7 2.5v5.5c0 4.3-2.8 7.4-7 9-4.2-1.6-7-4.7-7-9V6zM12 8.5v4M12 15.3v.2',
  chat: 'M5 5h14v11h-8l-4 3.5V16H5z',
  steps: 'M6 4a2 2 0 100 4 2 2 0 000-4zM18 16a2 2 0 100 4 2 2 0 000-4zM8 6h6.5a3 3 0 010 6h-5a3 3 0 000 6H16',
  widget: 'M4.5 5h15v14h-15zM4.5 9.5h15M9.5 9.5V19',
  skill: 'M13 3.5L5.5 13.5H12L11 20.5l7.5-10H12z',
  memory: 'M7 4h10v16l-5-3.5L7 20z',
  globe: 'M12 4a8 8 0 100 16 8 8 0 000-16zM4 12h16M12 4c5 5 5 11 0 16M12 4c-5 5-5 11 0 16',
  page: 'M6.5 4h8l3.5 3.5V20H6.5zM9.5 11h5M9.5 14.5h5',
  tabs: 'M4 8h11v11H4zM8 8V5h12v11h-5',
  pointer: 'M6 4.5l12.5 7-5.5 1.6L10.3 18.5z',
  keyboard: 'M3.5 7h17v10.5h-17zM7 10.5h.1M10.3 10.5h.1M13.6 10.5h.1M17 10.5h.1M8 14.3h8',
  camera: 'M4 8h3.5L9 5.5h6L16.5 8H20v10.5H4zM12 10.3a3 3 0 100 6 3 3 0 000-6z',
  code: 'M9 7.5L4.5 12 9 16.5M15 7.5l4.5 4.5-4.5 4.5',
  plug: 'M9 4v4.5M15 4v4.5M6.5 8.5h11V12a5.5 5.5 0 01-11 0zM12 17.5V21',
  history: 'M12 4.5a7.5 7.5 0 11-7 4.8M4.5 4.5v5h5M12 8.5V12l2.5 2',
};

const NS = 'http://www.w3.org/2000/svg';

export function icon(name, cls = '') {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `i${cls ? ` ${cls}` : ''}`);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', PATHS[name] || PATHS.plug);
  svg.append(path);
  return svg;
}

/** The WallyCan mark, coloured by --accent and --accent-2 so it follows a restyled app. */
export function logo() {
  const el = document.createElement('span');
  el.className = 'logo';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = '<svg viewBox="0 0 32 32"><path d="M7.5 10.5l4.2 11L16 12.2l4.3 9.3 4.2-11"/></svg>';
  return el;
}

/** Fill <… data-icon="name"> placeholders in static markup. */
export function fillIcons(root) {
  for (const el of root.querySelectorAll('[data-icon]')) el.prepend(icon(el.dataset.icon));
}
