import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { listQuizzes, loadQuiz, normalizeAnswerText, normalizeQuiz, QuizError } from '../src/quizzes.js';

const examples = path.resolve(import.meta.dirname, '../examples');

describe('normalizeQuiz', () => {
  it('turns the short form into a single part and maps choice answers to option indexes', () => {
    const quiz = normalizeQuiz(
      { title: 'T', questions: [{ text: 'Capital?', type: 'choice', options: ['Oslo', 'Stockholm'], answer: 'Stockholm' }] },
      'id',
    );
    assert.equal(quiz.questions[0].text, 'Capital?');
    assert.deepEqual(quiz.questions[0].parts[0], {
      id: '0.0',
      text: '',
      hostNote: '',
      image: null,
      type: 'choice',
      points: 1,
      options: ['Oslo', 'Stockholm'],
      answer: 1,
    });
  });

  it('accepts numeric options and answers from YAML', () => {
    const quiz = normalizeQuiz({ questions: [{ type: 'choice', options: [1972, 1974], answer: 1974 }] }, 'id');
    assert.equal(quiz.questions[0].parts[0].answer, 1);
  });

  it('accepts an existing theme and reports an unknown one', () => {
    assert.equal(normalizeQuiz({ theme: 'new-year', questions: [{ type: 'text' }] }, 'id').theme, 'new-year');
    assert.throws(() => normalizeQuiz({ theme: '../style', questions: [{ type: 'text' }] }, 'id'), /theme "..\/style" does not exist, available: .*new-year/);
  });
});

describe('normalizeAnswerText', () => {
  it('ignores case, punctuation, apostrophes and spacing', () => {
    assert.equal(normalizeAnswerText(' Don’t  Stop Me Now! '), normalizeAnswerText("dont stop me now"));
    assert.equal(normalizeAnswerText('2010–2013'), normalizeAnswerText('2010 - 2013'));
    assert.equal(normalizeAnswerText('Young Wild & Free'), 'young wild free');
    assert.notEqual(normalizeAnswerText('Göteborg'), normalizeAnswerText('Goteborg'));
  });

  it('reports every problem at once', () => {
    assert.throws(
      () =>
        normalizeQuiz(
          {
            questions: [
              { type: 'choice', options: ['a'], answer: 'b' },
              { parts: [{ type: 'slider' }] },
              { type: 'text', image: '../secret.jpg' },
            ],
          },
          'id',
        ),
      (err) => {
        assert.ok(err instanceof QuizError);
        assert.equal(err.problems.length, 4);
        assert.match(err.problems.join('\n'), /at least 2 alternatives/);
        assert.match(err.problems.join('\n'), /not one of the options/);
        assert.match(err.problems.join('\n'), /Question 2, part 1: type "slider"/);
        assert.match(err.problems.join('\n'), /inside the quiz folder/);
        return true;
      },
    );
  });
});

describe('loading from disk', () => {
  it('loads the example quiz including image checks', async () => {
    const quiz = await loadQuiz(examples, 'example-quiz');
    assert.equal(quiz.questions.length, 4);
    assert.equal(quiz.questions[2].parts.length, 2);
    assert.deepEqual(await listQuizzes(examples), [
      { id: 'example-quiz', title: 'Example Quiz', description: 'Shows every question type', questionCount: 4 },
    ]);
  });

  it('rejects folder names that try to leave the quizzes folder', async () => {
    await assert.rejects(loadQuiz(examples, '../src'), QuizError);
  });
});
