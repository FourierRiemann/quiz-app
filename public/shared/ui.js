/** Tiny DOM builder: h('button', { class: 'big', onClick }, 'Text'). Children are always inserted as text, never HTML. */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === false || value === null || value === undefined) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'class') el.className = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key in el && typeof value !== 'string') el[key] = value;
    else if (key === 'value') el.value = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

export function mount(root, ...nodes) {
  root.replaceChildren(...nodes.flat().filter(Boolean));
}

/** Loads /shared/themes/<theme>.css and sets data-theme on <html>; null goes back to the default look. */
export function applyTheme(theme) {
  const root = document.documentElement;
  if ((root.dataset.theme || null) === (theme || null)) return;
  document.getElementById('theme-css')?.remove();
  if (theme) {
    document.head.append(h('link', { id: 'theme-css', rel: 'stylesheet', href: `/shared/themes/${encodeURIComponent(theme)}.css` }));
    root.dataset.theme = theme;
  } else {
    delete root.dataset.theme;
  }
}

export function watchConnection(socket) {
  const banner = document.getElementById('offline');
  let timer;
  socket.on('connect', () => {
    clearTimeout(timer);
    banner.hidden = true;
  });
  // Short blips (e.g. phone switching networks) don't flash the banner
  socket.on('disconnect', () => {
    timer = setTimeout(() => (banner.hidden = false), 1500);
  });
}

let toastTimer;
export function toast(message) {
  let el = document.getElementById('toast');
  if (!el) {
    el = h('div', { id: 'toast', class: 'toast', role: 'status' });
    document.body.append(el);
  }
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}

/** Emits a socket event and resolves with the server's reply ({ ok } or { error }). */
export function request(socket, event, payload = {}) {
  return new Promise((resolve) => {
    socket.timeout(8000).emit(event, payload, (err, reply) => {
      resolve(err ? { error: 'No answer from the server, check your connection' } : reply);
    });
  });
}

export function resultsTable(results, { highlightMe = false, showPending = false } = {}) {
  return h(
    'div',
    { class: 'table-wrap' },
    h(
      'table',
      { class: 'results' },
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          h('th', null, '#'),
          h('th', { class: 'team-col' }, 'Team'),
          results.questions.map((q, i) => h('th', { title: q.title }, `Q${i + 1}`)),
          h('th', null, 'Total'),
        ),
      ),
      h(
        'tbody',
        null,
        results.teams.map((t) =>
          h(
            'tr',
            { class: highlightMe && t.isMe ? 'me' : '' },
            h('td', null, t.rank),
            h('td', { class: 'team-col' }, t.name, showPending && t.pending ? h('span', { class: 'badge warn' }, `${t.pending} to check`) : null),
            t.perQuestion.map((p) => h('td', null, p)),
            h('td', { class: 'total' }, t.total),
          ),
        ),
      ),
    ),
  );
}
