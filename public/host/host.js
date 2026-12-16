import { applyTheme, h, mount, request, resultsTable, toast, watchConnection } from '/shared/ui.js';

const app = document.getElementById('app');
const socket = io();
watchConnection(socket);

let state = null;
let tab = 'questions';
let onlyPending = false;
let publicUrl = '';

fetch('/info')
  .then((res) => res.json())
  .then((info) => {
    publicUrl = info.publicUrl;
    if (state) scheduleRender();
  })
  .catch(() => {});

socket.on('state', (next) => {
  const phaseChanged = next.phase !== state?.phase;
  state = next;
  applyTheme(next.theme);
  if (phaseChanged) tab = state.phase === 'finished' ? 'scores' : 'questions';
  scheduleRender();
});

// Live updates arrive whenever a team answers. Re-rendering in the middle of a click or while
// the question dropdown is open would swallow the click, so wait until the host is done.
let pointerDown = false;
let dirty = false;

function busy() {
  return pointerDown || document.activeElement?.tagName === 'SELECT';
}

function scheduleRender() {
  dirty = true;
  if (!busy()) flushRender();
}

function flushRender() {
  if (dirty && !busy()) {
    dirty = false;
    render();
  }
}

document.addEventListener('pointerdown', () => (pointerDown = true), true);
document.addEventListener('pointerup', () => {
  pointerDown = false;
  setTimeout(flushRender, 0); // after the click event has fired
}, true);
document.addEventListener('pointercancel', () => (pointerDown = false), true);
document.addEventListener('focusout', () => setTimeout(flushRender, 0));

async function act(event, payload, { confirmText } = {}) {
  if (confirmText && !window.confirm(confirmText)) return null;
  const reply = await request(socket, event, payload);
  if (reply.error) toast(reply.error);
  return reply;
}

document.addEventListener('keydown', (event) => {
  if (state?.phase !== 'running' || tab !== 'questions') return;
  if (event.target.closest('input, textarea, select') || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === 'ArrowRight') act('next');
  if (event.key === 'ArrowLeft') act('prev');
});

const phaseLabels = { idle: 'No quiz open', lobby: 'Lobby', running: 'Running', finished: 'Finished' };

function render() {
  // Keep the scroll position; the page re-renders on every live update
  const scroll = window.scrollY;
  const header = h(
    'header',
    { class: 'host-header' },
    h('h1', null, state.quiz?.title || 'Quiz host'),
    h('span', { class: `badge ${state.phase === 'running' ? 'good' : ''}` }, phaseLabels[state.phase]),
  );
  const screens = { idle: idleScreen, lobby: lobbyScreen, running: runningScreen, finished: finishedScreen };
  mount(app, header, screens[state.phase]());
  window.scrollTo(0, scroll);
}

// ---------- idle: choose a quiz ----------

function idleScreen() {
  const list = state.quizzes.length
    ? state.quizzes.map((quiz) =>
        h(
          'div',
          { class: 'card quiz-item' },
          h(
            'div',
            { class: 'spacer' },
            h('h3', null, quiz.title, ' ', h('span', { class: 'muted' }, `(${quiz.id})`)),
            quiz.problems
              ? h('ul', { class: 'problems' }, quiz.problems.map((p) => h('li', null, p)))
              : h('p', { class: 'muted' }, `${quiz.questionCount} questions${quiz.description ? ` · ${quiz.description}` : ''}`),
          ),
          h('button', { class: 'primary', disabled: Boolean(quiz.problems), onClick: () => act('open', { quizId: quiz.id }) }, 'Open'),
        ),
      )
    : h('div', { class: 'card' }, h('p', null, 'No quizzes found. Add a folder with a quiz.yaml to the quizzes folder.'));

  return h(
    'div',
    null,
    h('div', { class: 'row' }, h('h2', { class: 'spacer' }, 'Choose a quiz'), h('button', { onClick: () => act('refreshQuizzes') }, 'Refresh list')),
    list,
  );
}

// ---------- lobby ----------

function joinBox() {
  if (!publicUrl) return null;
  return h(
    'div',
    { class: 'card join-box' },
    h('img', { src: '/qr.svg', alt: 'QR code to join' }),
    h('div', null, h('p', { class: 'muted' }, 'Players join at'), h('div', { class: 'join-url' }, publicUrl)),
  );
}

function teamList(teams, { showAnswered = false, totalParts = 0 } = {}) {
  if (!teams.length) return h('p', { class: 'muted' }, 'No teams yet.');
  return h(
    'ul',
    { class: 'team-list' },
    teams.map((team) =>
      h(
        'li',
        null,
        h('span', { class: `dot ${team.connected ? 'on' : ''}`, title: team.connected ? 'Connected' : 'Not connected' }),
        h('span', { class: 'spacer' }, team.name),
        team.status === 'pending' && h('span', { class: 'badge warn' }, 'wants to join'),
        team.status === 'pending' && h('button', { class: 'small primary', onClick: () => act('admit', { teamId: team.id }) }, 'Let in'),
        showAnswered &&
          team.status === 'playing' &&
          h(
            'span',
            { class: `badge ${team.answeredParts === totalParts ? 'good' : ''}` },
            team.answeredParts === totalParts ? 'answered' : `${team.answeredParts}/${totalParts}`,
          ),
        h(
          'button',
          {
            class: 'small danger',
            title: 'Remove team',
            onClick: () => act('removeTeam', { teamId: team.id }, { confirmText: `Remove ${team.name} and all their answers?` }),
          },
          '✕',
        ),
      ),
    ),
  );
}

function lobbyScreen() {
  return h(
    'div',
    null,
    joinBox(),
    h('div', { class: 'card' }, h('h2', null, `Teams (${state.teams.length})`), teamList(state.teams)),
    h(
      'div',
      { class: 'row' },
      h('button', { class: 'primary', onClick: () => act('start') }, `Start quiz with ${state.teams.length} team${state.teams.length === 1 ? '' : 's'}`),
      h('span', { class: 'spacer' }),
      h('button', { onClick: () => act('close', {}, { confirmText: 'Cancel this quiz? Joined teams are removed.' }) }, 'Cancel'),
    ),
  );
}

// ---------- running ----------

function tabs(items) {
  return h(
    'nav',
    { class: 'tabs' },
    items.map(([id, label]) =>
      h(
        'button',
        {
          class: tab === id ? 'active' : '',
          onClick: () => {
            tab = id;
            render();
          },
        },
        label,
      ),
    ),
  );
}

function pendingCount() {
  return state.results.teams.reduce((sum, t) => sum + t.pending, 0);
}

function runningScreen() {
  const check = pendingCount();
  return h(
    'div',
    null,
    tabs([
      ['questions', 'Questions'],
      ['correct', `Correction${check ? ` (${check})` : ''}`],
      ['scores', 'Scoreboard'],
    ]),
    tab === 'questions' && questionsTab(),
    tab === 'correct' && correctionTab(),
    tab === 'scores' && resultsTable(state.results, { showPending: true }),
  );
}

function questionsTab() {
  const { question, quiz, currentIndex } = state;
  const last = currentIndex === quiz.questions.length - 1;
  const playing = state.teams.filter((t) => t.status === 'playing');
  const done = playing.filter((t) => t.answeredParts === question.parts.length).length;

  const jump = h(
    'select',
    { onChange: (e) => { e.target.blur(); act('goTo', { index: Number(e.target.value) }); }, 'aria-label': 'Jump to question' },
    quiz.questions.map((q) => h('option', { value: String(q.index), selected: q.index === currentIndex }, `${q.index + 1}. ${q.title}`)),
  );

  return h(
    'div',
    null,
    h(
      'div',
      { class: 'nav' },
      h('button', { disabled: currentIndex === 0, onClick: () => act('prev') }, '← Previous'),
      jump,
      last
        ? h('button', { class: 'primary', onClick: () => act('finish', {}, { confirmText: 'Finish the quiz? Players can no longer answer.' }) }, 'Finish quiz')
        : h('button', { class: 'primary', onClick: () => act('next') }, 'Next →'),
      h('span', { class: 'spacer' }),
      h('span', { class: 'muted' }, 'Arrow keys work too'),
    ),
    h(
      'div',
      { class: 'grid-2' },
      h('div', null, questionCard(question)),
      h(
        'div',
        null,
        h(
          'div',
          { class: 'card' },
          h('h3', null, `Answered: ${done} of ${playing.length}`),
          teamList(state.teams, { showAnswered: true, totalParts: question.parts.length }),
        ),
        !last && h('button', { class: 'danger', onClick: () => act('finish', {}, { confirmText: 'Finish the quiz now? Remaining questions are skipped.' }) }, 'Finish quiz early'),
      ),
    ),
  );
}

function hostNote(text) {
  return text && h('p', { class: 'host-note', title: 'Only you see this' }, h('span', { class: 'host-note-label' }, 'Only for you'), text);
}

function questionCard(question) {
  const multipart = question.parts.length > 1;
  return h(
    'article',
    { class: 'card' },
    h('div', { class: 'question-meta' }, `Question ${question.index + 1} of ${question.total}`),
    h('h2', null, question.title),
    question.text && h('p', null, question.text),
    hostNote(question.hostNote),
    question.image && h('img', { class: 'question-image', src: question.image, alt: '' }),
    question.parts.map((part, i) =>
      h(
        'section',
        { class: 'part' },
        h(
          'div',
          { class: 'part-label' },
          multipart ? `${String.fromCharCode(97 + i)}) ` : '',
          part.text,
          h('span', { class: 'badge' }, `${part.points} p`),
        ),
        hostNote(part.hostNote),
        part.image && h('img', { class: 'part-image', src: part.image, alt: '' }),
        part.type === 'choice'
          ? h(
              'div',
              { class: 'options' },
              part.options.map((option, index) => h('button', { type: 'button', disabled: true, class: index === part.answer ? 'correct' : '' }, option)),
            )
          : h('p', { class: 'answer-key' }, part.answer.length ? `Answer: ${part.answer.join(' / ')}` : 'Written answer, check it manually'),
      ),
    ),
  );
}

// ---------- correction ----------

function verdictBadge(cell) {
  if (cell.value === null) return h('span', { class: 'badge warn' }, 'check');
  const label = cell.overridden ? (cell.value ? 'passed' : 'failed') : cell.value ? 'auto ✓' : 'auto ✗';
  return h('span', { class: `badge ${cell.value ? 'good' : 'bad'}` }, label);
}

function correctionTab() {
  const { results } = state;
  const lastQuestion = state.phase === 'running' ? state.maxShownIndex : results.questions.length - 1;
  const questions = results.questions.slice(0, lastQuestion + 1);

  const filter = h(
    'label',
    { class: 'row' },
    h('input', {
      type: 'checkbox',
      checked: onlyPending,
      onChange: (e) => {
        onlyPending = e.target.checked;
        render();
      },
    }),
    'Only show answers that need checking',
  );

  const sections = questions.map((question) => {
    const parts = question.parts
      .map((part) => {
        const rows = results.teams.filter((team) => !onlyPending || team.cells[part.id].value === null);
        if (!rows.length) return null;
        return h(
          'div',
          null,
          h(
            'div',
            { class: 'part-heading' },
            h('strong', null, part.text || 'Answer'),
            ' ',
            part.hostNote && h('span', { class: 'muted' }, `${part.hostNote} `),
            part.correct && h('span', { class: 'answer-key' }, `→ ${part.correct}`),
            h('span', { class: 'badge' }, `${part.points} p`),
          ),
          h(
            'div',
            { class: 'table-wrap' },
            h(
              'table',
              { class: 'correction' },
              h(
                'tbody',
                null,
                rows.map((team) => {
                  const cell = team.cells[part.id];
                  const mark = (verdict) => act('mark', { teamId: team.id, partId: part.id, verdict });
                  return h(
                    'tr',
                    { class: cell.value === null ? 'pending' : '' },
                    h('td', { class: 'team-col' }, team.name),
                    h('td', { class: 'answer' }, cell.answer || h('span', { class: 'muted' }, '(no answer)')),
                    h('td', null, verdictBadge(cell)),
                    h(
                      'td',
                      null,
                      h(
                        'div',
                        { class: 'verdict-buttons' },
                        h('button', { class: `small pass ${cell.overridden && cell.value ? 'on' : ''}`, onClick: () => mark(true) }, '✓ Pass'),
                        h('button', { class: `small fail ${cell.overridden && !cell.value ? 'on' : ''}`, onClick: () => mark(false) }, '✗ Fail'),
                        cell.overridden && h('button', { class: 'small', title: 'Back to automatic correction', onClick: () => mark(null) }, '↺'),
                      ),
                    ),
                  );
                }),
              ),
            ),
          ),
        );
      })
      .filter(Boolean);
    if (!parts.length) return null;
    return h('div', { class: 'card' }, h('h3', null, `${question.index + 1}. ${question.title}`), parts);
  });

  const visible = sections.filter(Boolean);
  return h(
    'div',
    null,
    h('div', { class: 'card' }, filter),
    !results.teams.length && h('p', { class: 'muted' }, 'No teams are playing.'),
    visible.length ? visible : results.teams.length && h('p', { class: 'muted' }, onlyPending ? 'Nothing left to check 🎉' : 'No answers yet.'),
  );
}

// ---------- finished ----------

function finishedScreen() {
  const check = pendingCount();
  return h(
    'div',
    null,
    h(
      'div',
      { class: 'card row' },
      h(
        'button',
        { class: state.shared ? '' : 'primary', onClick: () => act('share', { shared: !state.shared }) },
        state.shared ? 'Hide results from players' : 'Share results with players',
      ),
      state.shared && h('span', { class: 'badge good' }, 'Players can see the results'),
      h('a', { class: 'button', href: '/results.csv', download: '' }, 'Download CSV'),
      h('span', { class: 'spacer' }),
      h('button', { onClick: () => act('resume', {}, { confirmText: 'Go back to the questions? Sharing is turned off.' }) }, 'Back to questions'),
      h(
        'button',
        {
          class: 'danger',
          onClick: async () => {
            const reply = await act('close', {}, { confirmText: 'Close the quiz? Results are saved to the results folder, then everything is cleared.' });
            if (reply?.archived) toast(`Saved results as ${reply.archived}`);
          },
        },
        'Close quiz',
      ),
    ),
    tabs([
      ['scores', 'Scoreboard'],
      ['correct', `Correction${check ? ` (${check})` : ''}`],
    ]),
    tab === 'scores' &&
      h(
        'div',
        null,
        check > 0 && h('p', { class: 'badge warn' }, `${check} answers still need checking`),
        resultsTable(state.results, { showPending: true }),
      ),
    tab === 'correct' && correctionTab(),
  );
}
