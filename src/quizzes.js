import { existsSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';

export const QUIZ_FILES = ['quiz.yaml', 'quiz.yml', 'quiz.json'];
export const THEMES_DIR = path.resolve(import.meta.dirname, '../public/shared/themes');
export const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif']);
const TYPES = new Set(['choice', 'text']);

export class QuizError extends Error {
  constructor(problems) {
    super(problems.join('\n'));
    this.problems = problems;
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const asText = (v) => (v === undefined || v === null ? '' : String(v).trim());

/** Case, punctuation and spacing are ignored, so "Don’t stop!" matches "dont stop" and "2010–2013" matches "2010 - 2013". */
export function normalizeAnswerText(value) {
  return asText(value)
    .normalize('NFKC')
    .toLocaleLowerCase('sv')
    .replace(/['’`´]/g, '')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function availableThemes() {
  try {
    return readdirSync(THEMES_DIR)
      .filter((f) => f.endsWith('.css'))
      .map((f) => f.slice(0, -4))
      .sort();
  } catch {
    return [];
  }
}

function normalizeTheme(value, problems) {
  const theme = asText(value);
  if (!theme) return null;
  if (!/^[a-z0-9-]+$/.test(theme) || !existsSync(path.join(THEMES_DIR, `${theme}.css`))) {
    problems.push(`theme "${theme}" does not exist, available: ${availableThemes().join(', ') || 'none'}`);
    return null;
  }
  return theme;
}

/** Quiz folder names are used as ids, so they must be plain folder names. */
export function isValidQuizId(id) {
  return typeof id === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]*$/u.test(id) && !id.includes('..');
}

function normalizeImage(value, where, problems) {
  if (value === undefined || value === null || value === '') return null;
  const image = asText(value).replaceAll('\\', '/');
  const normalized = path.posix.normalize(image);
  if (path.posix.isAbsolute(normalized) || normalized.startsWith('..')) {
    problems.push(`${where}: image "${image}" must be a path inside the quiz folder, e.g. images/q1.jpg`);
    return null;
  }
  if (!IMAGE_EXTENSIONS.has(path.posix.extname(normalized).toLowerCase())) {
    problems.push(`${where}: image "${image}" must be one of ${[...IMAGE_EXTENSIONS].join(', ')}`);
    return null;
  }
  return normalized;
}

function normalizePart(raw, qi, pi, where, problems) {
  if (!isPlainObject(raw)) {
    problems.push(`${where}: must be an object with at least "type" and "text"`);
    return null;
  }
  const type = asText(raw.type || 'text').toLowerCase();
  if (!TYPES.has(type)) {
    problems.push(`${where}: type "${raw.type}" is unknown, use "choice" or "text"`);
  }
  const points = raw.points === undefined ? 1 : Number(raw.points);
  if (!Number.isFinite(points) || points < 0) {
    problems.push(`${where}: points must be a number of 0 or more`);
  }
  const part = {
    id: `${qi}.${pi}`,
    text: asText(raw.text),
    hostNote: asText(raw.hostNote),
    image: normalizeImage(raw.image, where, problems),
    type,
    points: Number.isFinite(points) ? points : 1,
  };

  if (type === 'choice') {
    const options = Array.isArray(raw.options) ? raw.options.map(asText) : [];
    if (options.length < 2) problems.push(`${where}: a choice part needs "options" with at least 2 alternatives`);
    if (options.some((o) => !o)) problems.push(`${where}: options cannot be empty`);
    if (new Set(options).size !== options.length) problems.push(`${where}: options must be unique`);
    part.options = options;
    part.answer = null;
    if (raw.answer !== undefined && raw.answer !== null) {
      const index = options.indexOf(asText(raw.answer));
      if (index === -1) {
        problems.push(`${where}: answer "${asText(raw.answer)}" is not one of the options`);
      } else {
        part.answer = index;
      }
    }
  } else {
    const accepted = raw.answer === undefined || raw.answer === null ? [] : [raw.answer].flat();
    part.answer = accepted.map(asText).filter(Boolean);
  }
  return part;
}

/**
 * Turns a parsed quiz file into the internal format. Throws QuizError with
 * every problem found, so the host sees all mistakes at once.
 */
export function normalizeQuiz(raw, id) {
  const problems = [];
  if (!isPlainObject(raw)) throw new QuizError(['The quiz file must contain "title" and "questions"']);
  const questions = Array.isArray(raw.questions) ? raw.questions : [];
  if (questions.length === 0) problems.push('"questions" must be a list with at least one question');

  const normalized = questions.map((q, qi) => {
    const where = `Question ${qi + 1}`;
    if (!isPlainObject(q)) {
      problems.push(`${where}: must be an object`);
      return null;
    }
    // Shorthand: a question without "parts" is a single part itself
    const hasParts = q.parts !== undefined;
    if (hasParts && (!Array.isArray(q.parts) || q.parts.length === 0)) {
      problems.push(`${where}: "parts" must be a list with at least one part`);
    }
    const rawParts = hasParts ? (Array.isArray(q.parts) ? q.parts : []) : [{ ...q, text: '', image: null }];
    const parts = rawParts
      .map((p, pi) => normalizePart(p, qi, pi, hasParts ? `${where}, part ${pi + 1}` : where, problems))
      .filter(Boolean);
    return {
      index: qi,
      title: asText(q.title) || `Question ${qi + 1}`,
      text: asText(q.text),
      // In the short form the note belongs to the single part instead
      hostNote: hasParts ? asText(q.hostNote) : '',
      image: normalizeImage(q.image, where, problems),
      parts,
    };
  });

  const theme = normalizeTheme(raw.theme, problems);
  if (problems.length) throw new QuizError(problems);
  return {
    id,
    title: asText(raw.title) || id,
    description: asText(raw.description),
    theme,
    questions: normalized,
  };
}

export function quizImages(quiz) {
  return quiz.questions.flatMap((q) => [q.image, ...q.parts.map((p) => p.image)]).filter(Boolean);
}

async function findQuizFile(folder) {
  for (const name of QUIZ_FILES) {
    const file = path.join(folder, name);
    try {
      await fs.access(file);
      return file;
    } catch {
      // try the next name
    }
  }
  return null;
}

export async function loadQuiz(quizDir, id) {
  if (!isValidQuizId(id)) throw new QuizError([`"${id}" is not a valid quiz folder name`]);
  const folder = path.join(quizDir, id);
  const file = await findQuizFile(folder);
  if (!file) throw new QuizError([`No ${QUIZ_FILES.join(' / ')} found in ${id}/`]);

  let raw;
  try {
    const content = await fs.readFile(file, 'utf8');
    raw = file.endsWith('.json') ? JSON.parse(content) : YAML.parse(content);
  } catch (err) {
    throw new QuizError([`${path.basename(file)} could not be read: ${err.message}`]);
  }
  const quiz = normalizeQuiz(raw, id);

  const missing = [];
  for (const image of quizImages(quiz)) {
    try {
      await fs.access(path.join(folder, image));
    } catch {
      missing.push(`Image not found: ${id}/${image}`);
    }
  }
  if (missing.length) throw new QuizError(missing);
  return quiz;
}

/** Lists every quiz folder, including broken ones with their problems. */
export async function listQuizzes(quizDir) {
  let entries;
  try {
    entries = await fs.readdir(quizDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const folders = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && isValidQuizId(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, 'sv'));

  return Promise.all(
    folders.map(async (id) => {
      try {
        const quiz = await loadQuiz(quizDir, id);
        return { id, title: quiz.title, description: quiz.description, questionCount: quiz.questions.length };
      } catch (err) {
        return { id, title: id, problems: err.problems || [err.message] };
      }
    }),
  );
}
