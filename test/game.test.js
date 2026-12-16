import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { ANSWER_GRACE_MS, Game, GameError } from '../src/game.js';
import { normalizeQuiz } from '../src/quizzes.js';

const quiz = normalizeQuiz(
  {
    title: 'Test',
    questions: [
      { title: 'One', type: 'choice', options: ['A', 'B', 'C'], answer: 'B', points: 2 },
      {
        title: 'Two',
        parts: [
          { text: 'Band?', type: 'text', answer: ['ABBA', 'Abba!'] },
          { text: 'Opinion', type: 'text', hostNote: 'Read this out loud' },
        ],
      },
    ],
  },
  'test',
);

describe('Game', () => {
  let game;
  let clock;

  beforeEach(() => {
    clock = 1_000;
    game = new Game({ now: () => clock });
    game.open(quiz);
  });

  it('includes lobby teams at start, and lets late teams in only when the host admits them', () => {
    const early = game.register('  Early   birds ');
    assert.equal(early.name, 'Early birds');
    game.start();
    assert.equal(game.team(early.id).status, 'playing');

    const late = game.register('Late');
    assert.equal(late.status, 'pending');
    assert.equal(game.playerView(late.id).question, undefined);
    assert.throws(() => game.answer(late.id, '0.0', 1), /not been let in/);

    game.admit(late.id);
    assert.equal(game.playerView(late.id).question.index, 0);
  });

  it('rejects duplicate team names regardless of case', () => {
    game.register('Quizzards');
    assert.throws(() => game.register('QUIZZARDS'), GameError);
  });

  it('only accepts answers for the shown question, with a short grace period after moving on', () => {
    const team = game.register('T');
    game.start();
    game.answer(team.id, '0.0', 1);
    game.next();
    game.answer(team.id, '1.1', 'x');
    assert.throws(() => game.answer(team.id, '0.0', 5), /Invalid alternative/);

    clock += ANSWER_GRACE_MS - 1;
    game.answer(team.id, '0.0', 2); // late autosave from the previous question
    clock += 2;
    assert.throws(() => game.answer(team.id, '0.0', 1), /closed/);

    game.prev(); // host goes back: the question opens again
    game.answer(team.id, '0.0', 1);
    assert.equal(game.state.answers[team.id]['0.0'].value, 1);
  });

  it('never sends correct answers or host notes to players', () => {
    const team = game.register('T');
    game.start();
    const view = game.playerView(team.id);
    assert.equal('answer' in view.question.parts[0], false);
    assert.equal(game.hostView().question.parts[0].answer, 1);

    game.next();
    assert.doesNotMatch(JSON.stringify(game.playerView(team.id)), /Read this out loud|ABBA/);
    assert.equal(game.hostView().question.parts[1].hostNote, 'Read this out loud');
  });

  it('scores choices and matching text automatically, and leaves the rest for the host', () => {
    const a = game.register('A');
    const b = game.register('B');
    game.start();
    game.answer(a.id, '0.0', 1);
    game.answer(b.id, '0.0', 0);
    game.next();
    game.answer(a.id, '1.0', ' abba! ');
    game.answer(a.id, '1.1', 'Pizza');
    game.answer(b.id, '1.0', 'Roxette');

    let results = game.results();
    const [first, second] = results.teams;
    assert.deepEqual([first.name, first.total, first.pending], ['A', 3, 1]);
    assert.deepEqual([second.name, second.total, second.pending], ['B', 0, 1]); // empty opinion counts as wrong
    assert.equal(second.cells['1.0'].value, null);

    game.mark(a.id, '1.1', true);
    game.mark(b.id, '0.0', true);
    results = game.results();
    assert.deepEqual(
      results.teams.map((t) => [t.name, t.total, t.rank]),
      [
        ['A', 4, 1],
        ['B', 2, 2],
      ],
    );
    game.mark(b.id, '0.0', null);
    assert.equal(game.results().teams[1].total, 0);
  });

  it('shares results with players only when the host chooses to', () => {
    const team = game.register('T');
    game.start();
    game.finish();
    assert.equal(game.playerView(team.id).results, undefined);
    game.share(true);
    assert.equal(game.playerView(team.id).results.teams[0].isMe, true);
    assert.equal(game.playerView(null).results.teams[0].isMe, false);
  });

  it('archives results on close and resets everything', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quiz-'));
    const stored = new Game({ dataDir });
    stored.open(quiz);
    const team = stored.register('Team; "quoted"');
    stored.start();
    stored.answer(team.id, '0.0', 1);
    await stored.save();

    const reloaded = new Game({ dataDir });
    await reloaded.load();
    assert.equal(reloaded.teamByToken(team.token).name, 'Team; "quoted"');

    const base = await reloaded.archive(reloaded.close());
    assert.equal(reloaded.state.phase, 'idle');
    const csv = await fs.readFile(`${base}.csv`, 'utf8');
    assert.equal(csv, '\uFEFFRank;Team;One;Two;Total\r\n1;"Team; ""quoted""";2;0;2\r\n');
    const json = JSON.parse(await fs.readFile(`${base}.json`, 'utf8'));
    assert.equal(json.teams[0].token, undefined);
    await reloaded.save();
    await fs.rm(dataDir, { recursive: true });
  });
});
