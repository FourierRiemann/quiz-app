import { applyTheme, h, mount, request, resultsTable, toast, watchConnection } from '/shared/ui.js';

const TOKEN_KEY = 'quiz-team-token';
const SAVE_DELAY_MS = 400;

const app = document.getElementById('app');
// auth is a function so a reconnect always sends the latest token
const socket = io({ auth: (cb) => cb({ token: localStorage.getItem(TOKEN_KEY) }) });
watchConnection(socket);

let state = null;
let screenKey = null;
// partId → { input, status, timer, saving } for the text fields on screen
const textFields = new Map();
// partId → button[] for the choice parts on screen
const choiceButtons = new Map();

socket.on('state', (next) => {
  // No team means the host removed us or a new quiz started: forget the old team
  if (!next.team) localStorage.removeItem(TOKEN_KEY);
  state = next;
  applyTheme(next.theme);
  const key = [next.phase, next.quizTitle, next.team?.name, next.team?.status, next.question?.index, Boolean(next.results)].join('|');
  if (key !== screenKey) {
    flushAllText();
    screenKey = key;
    render();
  } else {
    syncAnswers();
  }
});

function waiting(emoji, title, text) {
  return h('div', { class: 'card center' }, h('div', { class: 'big-emoji' }, emoji), h('h1', null, title), text && h('p', { class: 'muted' }, text));
}

function render() {
  textFields.clear();
  choiceButtons.clear();
  const { phase, team } = state;

  if (phase === 'idle') {
    return mount(app, waiting('🎲', 'No quiz right now', 'This page updates by itself when the host opens a quiz.'));
  }
  if (state.canJoin) return mount(app, joinForm());
  if (!team) return mount(app, waiting('🏁', 'The quiz is over', 'Joining is closed for this quiz.'));

  if (phase === 'lobby') {
    return mount(app, waiting('⏳', `You're in, ${team.name}!`, 'Waiting for the quiz to start…'));
  }
  if (phase === 'running' && team.status === 'pending') {
    return mount(app, waiting('🚪', 'Almost there…', `Waiting for the host to let ${team.name} in.`));
  }
  if (phase === 'running' && state.question) return mount(app, questionScreen(state.question));
  if (phase === 'finished' && state.results) return mount(app, resultsScreen(state.results));
  if (phase === 'finished') {
    return mount(app, waiting('🧮', "That's it!", 'The host is correcting the answers. Results show up here if the host shares them.'));
  }
  mount(app, waiting('⏳', 'Hang on…', null));
}

function joinForm() {
  const error = h('div', { class: 'error' });
  const input = h('input', { type: 'text', name: 'team', maxlength: '30', autocomplete: 'off', placeholder: 'Team name', required: true });
  const button = h('button', { type: 'submit', class: 'primary' }, 'Join');

  async function submit(event) {
    event.preventDefault();
    button.disabled = true;
    error.textContent = '';
    const reply = await request(socket, 'register', { name: input.value });
    button.disabled = false;
    if (reply.error) {
      error.textContent = reply.error;
      return;
    }
    localStorage.setItem(TOKEN_KEY, reply.token);
  }

  const late = state.phase === 'running';
  setTimeout(() => input.focus(), 0);
  return h(
    'form',
    { class: 'card stack', onSubmit: submit },
    h('h1', null, state.quizTitle || 'Quiz'),
    h('p', { class: 'muted' }, late ? 'The quiz has already started. Join, and the host can let your team in.' : 'Choose a name for your team to join.'),
    input,
    error,
    button,
  );
}

function questionScreen(question) {
  const multipart = question.parts.length > 1;
  return h(
    'article',
    { class: 'card' },
    h('div', { class: 'question-meta' }, `Question ${question.index + 1} of ${question.total}`),
    h('h1', null, question.title),
    question.text && h('p', null, question.text),
    question.image && h('img', { class: 'question-image', src: question.image, alt: '' }),
    question.parts.map((part, i) =>
      h(
        'section',
        { class: 'part' },
        (part.text || multipart) && h('div', { class: 'part-label' }, multipart ? `${String.fromCharCode(97 + i)}) ` : '', part.text),
        part.image && h('img', { class: 'part-image', src: part.image, alt: '' }),
        part.type === 'choice' ? choicePart(part) : textPart(part),
      ),
    ),
  );
}

function choicePart(part) {
  const buttons = part.options.map((option, index) =>
    h(
      'button',
      {
        type: 'button',
        onClick: async () => {
          const value = state.myAnswers[part.id] === index ? null : index;
          state.myAnswers[part.id] = value;
          syncAnswers();
          const reply = await request(socket, 'answer', { partId: part.id, value });
          if (reply.error) toast(reply.error);
        },
      },
      option,
    ),
  );
  choiceButtons.set(part.id, buttons);
  queueMicrotask(syncAnswers);
  return h('div', { class: 'options' }, buttons);
}

function textPart(part) {
  const status = h('div', { class: 'save-status' });
  const input = h('textarea', { rows: 2, maxlength: '500', placeholder: 'Your answer', value: state.myAnswers[part.id] ?? '' });
  const field = { input, status, timer: null, saving: false };
  textFields.set(part.id, field);

  input.addEventListener('input', () => {
    status.textContent = 'Saving…';
    clearTimeout(field.timer);
    field.timer = setTimeout(() => saveText(part.id, field), SAVE_DELAY_MS);
  });
  input.addEventListener('blur', () => flushText(part.id, field));
  if (state.myAnswers[part.id]) status.textContent = 'Saved ✓';
  return h('div', null, input, status);
}

async function saveText(partId, field) {
  field.timer = null;
  field.saving = true;
  const reply = await request(socket, 'answer', { partId, value: field.input.value });
  field.saving = false;
  if (field.timer) return; // the user typed again meanwhile
  field.status.textContent = reply.error ? reply.error : 'Saved ✓';
}

function flushText(partId, field) {
  if (field.timer) {
    clearTimeout(field.timer);
    saveText(partId, field);
  }
}

function flushAllText() {
  for (const [partId, field] of textFields) flushText(partId, field);
}

/** Updates the current question in place, without disturbing what the user is typing. */
function syncAnswers() {
  const answers = state?.myAnswers || {};
  for (const [partId, buttons] of choiceButtons) {
    buttons.forEach((button, index) => button.classList.toggle('selected', answers[partId] === index));
  }
  for (const [partId, field] of textFields) {
    const busy = document.activeElement === field.input || field.timer || field.saving;
    if (!busy) field.input.value = answers[partId] ?? '';
  }
}

function resultsScreen(results) {
  const me = results.teams.find((t) => t.isMe);
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'card center' },
      h('div', { class: 'big-emoji' }, me?.rank === 1 ? '🏆' : '🎉'),
      h('h1', null, 'Results'),
      me && h('p', null, `${me.name}: place ${me.rank} with ${me.total} of ${results.maxTotal} points`),
    ),
    resultsTable(results, { highlightMe: true }),
  );
}
