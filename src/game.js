import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeAnswerText } from './quizzes.js';

export class GameError extends Error {}

export const LIMITS = { teamName: 30, textAnswer: 500, teams: 100 };
// A late text autosave for the previous question is still accepted for this long after the host moves on
export const ANSWER_GRACE_MS = 3000;
const STATE_VERSION = 1;

const newId = () => crypto.randomBytes(6).toString('hex');
const newToken = () => crypto.randomBytes(24).toString('base64url');

function emptyState() {
  return {
    version: STATE_VERSION,
    phase: 'idle', // idle → lobby → running ⇄ finished → idle
    gameId: null,
    quiz: null,
    currentIndex: 0,
    maxShownIndex: -1,
    previousIndex: null,
    navigatedAt: 0,
    teams: [], // { id, name, token, status: waiting | pending | playing, joinedAt }
    answers: {}, // teamId → partId → { value, at }
    marks: {}, // teamId → partId → true | false (host override)
    shared: false,
    openedAt: null,
    startedAt: null,
    finishedAt: null,
  };
}

export function cleanTeamName(name) {
  return String(name ?? '')
    .replace(/\p{C}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[";\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export class Game {
  constructor({ dataDir = null, now = () => Date.now() } = {}) {
    this.dataDir = dataDir;
    this.now = now;
    this.state = emptyState();
    this.listeners = new Set();
    this.saveTimer = null;
  }

  // ---------- persistence ----------

  get stateFile() {
    return this.dataDir && path.join(this.dataDir, 'state.json');
  }

  async load() {
    if (!this.stateFile) return;
    try {
      const saved = JSON.parse(await fs.readFile(this.stateFile, 'utf8'));
      if (saved?.version === STATE_VERSION) this.state = { ...emptyState(), ...saved };
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`Could not read ${this.stateFile}, starting fresh:`, err.message);
    }
  }

  async save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.stateFile) return;
    await fs.mkdir(this.dataDir, { recursive: true });
    const tmp = `${this.stateFile}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.state));
    await fs.rename(tmp, this.stateFile);
  }

  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  changed() {
    if (this.stateFile && !this.saveTimer) {
      this.saveTimer = setTimeout(() => this.save().catch((err) => console.error('Saving state failed:', err)), 200);
    }
    for (const listener of this.listeners) listener();
  }

  // ---------- lookups ----------

  get quiz() {
    return this.state.quiz;
  }

  team(teamId) {
    const team = this.state.teams.find((t) => t.id === teamId);
    if (!team) throw new GameError('Team not found');
    return team;
  }

  teamByToken(token) {
    if (typeof token !== 'string' || !token) return null;
    return this.state.teams.find((t) => t.token === token) || null;
  }

  findPart(partId) {
    for (const question of this.quiz?.questions || []) {
      const part = question.parts.find((p) => p.id === partId);
      if (part) return { question, part };
    }
    throw new GameError('Unknown question part');
  }

  requirePhase(...phases) {
    if (!phases.includes(this.state.phase)) throw new GameError(`Not possible while the quiz is ${this.state.phase}`);
  }

  // ---------- host actions ----------

  open(quiz) {
    this.requirePhase('idle', 'lobby');
    const keepTeams = this.state.phase === 'lobby';
    this.state = {
      ...emptyState(),
      teams: keepTeams ? this.state.teams : [],
      phase: 'lobby',
      gameId: newId(),
      quiz,
      openedAt: this.now(),
    };
    this.changed();
  }

  start() {
    this.requirePhase('lobby');
    for (const team of this.state.teams) team.status = 'playing';
    Object.assign(this.state, { phase: 'running', currentIndex: 0, maxShownIndex: 0, startedAt: this.now() });
    this.changed();
  }

  goTo(index) {
    this.requirePhase('running');
    if (!Number.isInteger(index) || index < 0 || index >= this.quiz.questions.length) {
      throw new GameError('No such question');
    }
    if (index === this.state.currentIndex) return;
    Object.assign(this.state, {
      previousIndex: this.state.currentIndex,
      navigatedAt: this.now(),
      currentIndex: index,
      maxShownIndex: Math.max(this.state.maxShownIndex, index),
    });
    this.changed();
  }

  next() {
    this.goTo(this.state.currentIndex + 1);
  }

  prev() {
    this.goTo(this.state.currentIndex - 1);
  }

  finish() {
    this.requirePhase('running');
    Object.assign(this.state, { phase: 'finished', finishedAt: this.now(), previousIndex: null });
    this.changed();
  }

  resume() {
    this.requirePhase('finished');
    Object.assign(this.state, { phase: 'running', shared: false, finishedAt: null });
    this.changed();
  }

  admit(teamId) {
    this.requirePhase('running', 'finished');
    const team = this.team(teamId);
    if (team.status === 'pending') {
      team.status = 'playing';
      this.changed();
    }
  }

  removeTeam(teamId) {
    this.team(teamId);
    this.state.teams = this.state.teams.filter((t) => t.id !== teamId);
    delete this.state.answers[teamId];
    delete this.state.marks[teamId];
    this.changed();
  }

  /** verdict: true = pass, false = fail, null = back to automatic correction */
  mark(teamId, partId, verdict) {
    this.requirePhase('running', 'finished');
    this.team(teamId);
    this.findPart(partId);
    if (![true, false, null].includes(verdict)) throw new GameError('Invalid verdict');
    const marks = (this.state.marks[teamId] ||= {});
    if (verdict === null) delete marks[partId];
    else marks[partId] = verdict;
    this.changed();
  }

  share(shared) {
    this.requirePhase('finished');
    this.state.shared = Boolean(shared);
    this.changed();
  }

  /** Ends the game. Returns the archived results (or null if the quiz never started). */
  close() {
    const started = ['running', 'finished'].includes(this.state.phase);
    const archive = started
      ? {
          quiz: this.quiz,
          openedAt: this.state.openedAt,
          startedAt: this.state.startedAt,
          finishedAt: this.state.finishedAt,
          closedAt: this.now(),
          teams: this.state.teams.map(({ token, ...team }) => team),
          answers: this.state.answers,
          marks: this.state.marks,
          results: this.results(),
          csv: this.resultsCsv(),
        }
      : null;
    this.state = emptyState();
    this.changed();
    return archive;
  }

  async archive(archive) {
    if (!archive || !this.dataDir) return null;
    const dir = path.join(this.dataDir, 'results');
    await fs.mkdir(dir, { recursive: true });
    const stamp = new Date(archive.closedAt).toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const base = path.join(dir, `${stamp}_${archive.quiz.id.replace(/[^\p{L}\p{N}_-]/gu, '_')}`);
    const { csv, ...json } = archive;
    await fs.writeFile(`${base}.json`, JSON.stringify(json, null, 2));
    await fs.writeFile(`${base}.csv`, csv);
    return base;
  }

  // ---------- player actions ----------

  register(rawName) {
    this.requirePhase('lobby', 'running');
    const name = cleanTeamName(rawName);
    if (!name) throw new GameError('Enter a team name');
    if (name.length > LIMITS.teamName) throw new GameError(`Team name can be at most ${LIMITS.teamName} characters`);
    const key = name.toLocaleLowerCase('sv');
    if (this.state.teams.some((t) => t.name.toLocaleLowerCase('sv') === key)) {
      throw new GameError('That team name is already taken');
    }
    if (this.state.teams.length >= LIMITS.teams) throw new GameError('The quiz is full');
    const team = {
      id: newId(),
      name,
      token: newToken(),
      status: this.state.phase === 'lobby' ? 'waiting' : 'pending',
      joinedAt: this.now(),
    };
    this.state.teams.push(team);
    this.changed();
    return team;
  }

  answer(teamId, partId, value) {
    this.requirePhase('running');
    const team = this.team(teamId);
    if (team.status !== 'playing') throw new GameError('Your team has not been let in yet');
    const { question, part } = this.findPart(partId);
    const { currentIndex, previousIndex, navigatedAt } = this.state;
    const justLeft = question.index === previousIndex && this.now() - navigatedAt < ANSWER_GRACE_MS;
    if (question.index !== currentIndex && !justLeft) throw new GameError('That question is closed');

    if (part.type === 'choice') {
      if (value !== null && !(Number.isInteger(value) && value >= 0 && value < part.options.length)) {
        throw new GameError('Invalid alternative');
      }
    } else {
      if (typeof value !== 'string') throw new GameError('Invalid answer');
      if (value.length > LIMITS.textAnswer) throw new GameError(`Answers can be at most ${LIMITS.textAnswer} characters`);
    }
    const answers = (this.state.answers[teamId] ||= {});
    if (value === null || value === '') delete answers[partId];
    else answers[partId] = { value, at: this.now() };
    this.changed();
  }

  // ---------- scoring ----------

  autoVerdict(value, part) {
    if (part.type === 'choice') {
      if (value === undefined || value === null) return false;
      if (part.answer === null) return null;
      return value === part.answer;
    }
    const text = normalizeAnswerText(value);
    if (!text) return false;
    return part.answer.some((a) => normalizeAnswerText(a) === text) ? true : null;
  }

  verdict(teamId, part) {
    const auto = this.autoVerdict(this.state.answers[teamId]?.[part.id]?.value, part);
    const mark = this.state.marks[teamId]?.[part.id];
    if (mark === true || mark === false) return { value: mark, auto, overridden: true };
    return { value: auto, auto, overridden: false };
  }

  answerText(value, part) {
    if (value === undefined || value === null) return '';
    return part.type === 'choice' ? part.options[value] ?? '' : value;
  }

  /** Scores for every admitted team, best first. Includes every answer for the host's correction view. */
  results() {
    if (!this.quiz) return null;
    const questions = this.quiz.questions.map((q) => ({
      index: q.index,
      title: q.title,
      maxPoints: q.parts.reduce((sum, p) => sum + p.points, 0),
      parts: q.parts.map((p) => ({
        id: p.id,
        text: p.text,
        hostNote: p.hostNote,
        type: p.type,
        points: p.points,
        correct: p.type === 'choice' ? (p.answer === null ? '' : p.options[p.answer]) : p.answer.join(' / '),
      })),
    }));

    const teams = this.state.teams
      .filter((t) => t.status === 'playing')
      .map((team) => {
        let pending = 0;
        const cells = {};
        const perQuestion = this.quiz.questions.map((q) =>
          q.parts.reduce((sum, part) => {
            const verdict = this.verdict(team.id, part);
            if (verdict.value === null) pending++;
            cells[part.id] = { answer: this.answerText(this.state.answers[team.id]?.[part.id]?.value, part), ...verdict };
            return sum + (verdict.value === true ? part.points : 0);
          }, 0),
        );
        const total = perQuestion.reduce((a, b) => a + b, 0);
        return { id: team.id, name: team.name, perQuestion, total, pending, cells };
      })
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'sv'));

    let rank = 0;
    teams.forEach((team, i) => {
      if (i === 0 || team.total !== teams[i - 1].total) rank = i + 1;
      team.rank = rank;
    });
    return { questions, teams, maxTotal: questions.reduce((sum, q) => sum + q.maxPoints, 0) };
  }

  resultsCsv() {
    const results = this.results();
    if (!results) return '';
    const header = ['Rank', 'Team', ...results.questions.map((q) => q.title), 'Total'];
    const rows = results.teams.map((t) => [t.rank, t.name, ...t.perQuestion, t.total]);
    // Semicolons and a BOM so Excel with Swedish settings opens it correctly
    return `\uFEFF${[header, ...rows].map((row) => row.map(csvCell).join(';')).join('\r\n')}\r\n`;
  }

  // ---------- views sent to clients ----------

  imageUrl(questionIndex, slot) {
    return `/img/${this.state.gameId}/${questionIndex}/${slot}`;
  }

  /** Resolves an image URL back to the quiz-relative path, or null if it does not exist. */
  imagePath(gameId, questionIndex, slot) {
    if (!this.quiz || gameId !== this.state.gameId) return null;
    const question = this.quiz.questions[questionIndex];
    if (!question) return null;
    if (slot === 'q') return question.image;
    return question.parts[Number(slot)]?.image || null;
  }

  questionView(question, { withAnswers }) {
    return {
      index: question.index,
      total: this.quiz.questions.length,
      title: question.title,
      text: question.text,
      image: question.image ? this.imageUrl(question.index, 'q') : null,
      parts: question.parts.map((p, pi) => ({
        id: p.id,
        text: p.text,
        type: p.type,
        points: p.points,
        options: p.options,
        image: p.image ? this.imageUrl(question.index, pi) : null,
        ...(withAnswers ? { answer: p.answer, hostNote: p.hostNote } : {}),
      })),
      ...(withAnswers ? { hostNote: question.hostNote } : {}),
    };
  }

  playerView(teamId) {
    const { phase, quiz } = this.state;
    const team = this.state.teams.find((t) => t.id === teamId) || null;
    const view = {
      phase,
      quizTitle: quiz?.title || null,
      theme: quiz?.theme || null,
      team: team && { name: team.name, status: team.status },
      canJoin: !team && ['lobby', 'running'].includes(phase),
    };
    if (phase === 'running' && team?.status === 'playing') {
      const question = quiz.questions[this.state.currentIndex];
      view.question = this.questionView(question, { withAnswers: false });
      const answers = this.state.answers[team.id] || {};
      view.myAnswers = Object.fromEntries(
        question.parts.filter((p) => answers[p.id]).map((p) => [p.id, answers[p.id].value]),
      );
    }
    if (phase === 'finished' && this.state.shared) {
      const results = this.results();
      view.results = {
        questions: results.questions.map((q) => ({ title: q.title, maxPoints: q.maxPoints })),
        maxTotal: results.maxTotal,
        teams: results.teams.map((t) => ({
          rank: t.rank,
          name: t.name,
          perQuestion: t.perQuestion,
          total: t.total,
          isMe: t.id === team?.id,
        })),
      };
    }
    return view;
  }

  hostView({ connectedTeamIds = new Set(), quizzes = [] } = {}) {
    const { phase, quiz, currentIndex } = this.state;
    const current = quiz && phase !== 'idle' && phase !== 'lobby' ? quiz.questions[currentIndex] : null;
    return {
      phase,
      quizzes,
      shared: this.state.shared,
      theme: quiz?.theme || null,
      quiz: quiz && {
        id: quiz.id,
        title: quiz.title,
        description: quiz.description,
        questions: quiz.questions.map((q) => ({ index: q.index, title: q.title })),
      },
      currentIndex,
      maxShownIndex: this.state.maxShownIndex,
      question: current && this.questionView(current, { withAnswers: true }),
      teams: this.state.teams.map((t) => ({
        id: t.id,
        name: t.name,
        status: t.status,
        connected: connectedTeamIds.has(t.id),
        answeredParts: current ? current.parts.filter((p) => this.state.answers[t.id]?.[p.id]).length : 0,
      })),
      results: phase === 'running' || phase === 'finished' ? this.results() : null,
    };
  }
}
