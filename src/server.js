import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import QRCode from 'qrcode';
import { Server } from 'socket.io';
import { Game, GameError } from './game.js';
import { createImageSender } from './images.js';
import { listQuizzes, loadQuiz, QuizError } from './quizzes.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function securityHeaders(req, res, next) {
  res.set({
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  next();
}

function createApp(publicDir) {
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeaders);
  app.use('/shared', express.static(path.join(root, 'public/shared')));
  app.use(express.static(path.join(root, 'public', publicDir)));
  return app;
}

/** Simple token bucket so a single phone can't flood the server. */
function rateLimiter(perSecond = 10, burst = 30) {
  let tokens = burst;
  let last = Date.now();
  return () => {
    const now = Date.now();
    tokens = Math.min(burst, tokens + ((now - last) / 1000) * perSecond);
    last = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}

/** Wraps a socket handler: runs it, and answers the client with { ok } or { error }. */
function handler(fn, limiter = () => true) {
  return async (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    if (!limiter()) return reply({ error: 'Slow down a little' });
    try {
      reply({ ok: true, ...(await fn(payload ?? {})) });
    } catch (err) {
      if (err instanceof GameError || err instanceof QuizError) return reply({ error: err.message });
      console.error(err);
      reply({ error: 'Something went wrong' });
    }
  };
}

export async function createQuizServer({
  quizDir,
  dataDir,
  playerPort = 8083,
  hostPort = 8084,
  publicUrl = '',
  listenHost = '0.0.0.0',
}) {
  const game = new Game({ dataDir });
  await game.load();
  let quizzes = await listQuizzes(quizDir);
  const sendImage = createImageSender(quizDir);

  // ---------- player app (the only part exposed to the internet) ----------
  const players = createApp('player');
  players.get('/img/:gameId/:question/:slot', (req, res) => {
    const index = Number(req.params.question);
    const { phase, maxShownIndex } = game.state;
    // Players only get images from questions that have been shown
    if (!['running', 'finished'].includes(phase) || !Number.isInteger(index) || index > maxShownIndex) {
      return res.sendStatus(404);
    }
    sendImage(res, game.quiz?.id, game.imagePath(req.params.gameId, index, req.params.slot));
  });

  // ---------- host app (LAN / Tailscale only) ----------
  const hosts = createApp('host');
  hosts.get('/img/:gameId/:question/:slot', (req, res) => {
    sendImage(res, game.quiz?.id, game.imagePath(req.params.gameId, Number(req.params.question), req.params.slot));
  });
  hosts.get('/results.csv', (req, res) => {
    if (!game.quiz) return res.sendStatus(404);
    res.attachment(`${game.quiz.id}-results.csv`).type('text/csv').send(game.resultsCsv());
  });
  hosts.get('/info', (req, res) => res.json({ publicUrl }));
  hosts.get('/qr.svg', async (req, res) => {
    if (!publicUrl) return res.sendStatus(404);
    res.type('image/svg+xml').send(await QRCode.toString(publicUrl, { type: 'svg', margin: 1 }));
  });

  const playerServer = http.createServer(players);
  const hostServer = http.createServer(hosts);
  const playerIo = new Server(playerServer, { maxHttpBufferSize: 8 * 1024 });
  const hostIo = new Server(hostServer);

  // ---------- live updates ----------
  const connections = new Map(); // teamId → number of open sockets

  const connectedTeamIds = () => new Set([...connections].filter(([, n]) => n > 0).map(([id]) => id));
  const sendPlayer = (socket) => socket.emit('state', game.playerView(socket.data.teamId));
  const sendHosts = () => hostIo.emit('state', game.hostView({ connectedTeamIds: connectedTeamIds(), quizzes }));

  let broadcastQueued = false;
  function broadcast() {
    if (broadcastQueued) return;
    broadcastQueued = true;
    setImmediate(() => {
      broadcastQueued = false;
      for (const socket of playerIo.of('/').sockets.values()) sendPlayer(socket);
      sendHosts();
    });
  }
  game.onChange(broadcast);

  function attachTeam(socket, teamId) {
    socket.data.teamId = teamId;
    connections.set(teamId, (connections.get(teamId) || 0) + 1);
  }

  playerIo.on('connection', (socket) => {
    const limiter = rateLimiter();
    const team = game.teamByToken(socket.handshake.auth?.token);
    if (team) attachTeam(socket, team.id);
    sendPlayer(socket);
    sendHosts();

    socket.on(
      'register',
      handler(({ name }) => {
        if (socket.data.teamId && game.state.teams.some((t) => t.id === socket.data.teamId)) {
          throw new GameError('You already have a team');
        }
        const created = game.register(name);
        attachTeam(socket, created.id);
        return { token: created.token };
      }, limiter),
    );
    socket.on(
      'answer',
      handler(({ partId, value }) => {
        if (!socket.data.teamId) throw new GameError('Join with a team name first');
        game.answer(socket.data.teamId, partId, value);
      }, limiter),
    );
    socket.on('disconnect', () => {
      const { teamId } = socket.data;
      if (teamId) connections.set(teamId, Math.max(0, (connections.get(teamId) || 1) - 1));
      sendHosts();
    });
  });

  hostIo.on('connection', async (socket) => {
    const actions = {
      refreshQuizzes: async () => {
        quizzes = await listQuizzes(quizDir);
        broadcast();
      },
      open: async ({ quizId }) => game.open(await loadQuiz(quizDir, quizId)),
      start: () => game.start(),
      next: () => game.next(),
      prev: () => game.prev(),
      goTo: ({ index }) => game.goTo(index),
      finish: () => game.finish(),
      resume: () => game.resume(),
      admit: ({ teamId }) => game.admit(teamId),
      removeTeam: ({ teamId }) => game.removeTeam(teamId),
      mark: ({ teamId, partId, verdict }) => game.mark(teamId, partId, verdict),
      share: ({ shared }) => game.share(shared),
      close: async () => {
        const file = await game.archive(game.close());
        return { archived: file && path.basename(file) };
      },
    };
    for (const [name, action] of Object.entries(actions)) socket.on(name, handler(action));

    // Re-scan on every host page load, so quizzes added over Samba show up after a refresh
    quizzes = await listQuizzes(quizDir);
    socket.emit('state', game.hostView({ connectedTeamIds: connectedTeamIds(), quizzes }));
  });

  const listen = (server, port) =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, listenHost, () => resolve(server.address().port));
    });

  return {
    game,
    playerPort: await listen(playerServer, playerPort),
    hostPort: await listen(hostServer, hostPort),
    async close() {
      playerIo.close();
      hostIo.close();
      await game.save();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const server = await createQuizServer({
    quizDir: path.resolve(env.QUIZ_DIR || '/quizzes'),
    dataDir: path.resolve(env.DATA_DIR || '/data'),
    playerPort: Number(env.PLAYER_PORT || 8083),
    hostPort: Number(env.HOST_PORT || 8084),
    publicUrl: env.PUBLIC_URL || '',
  });
  console.log(`Players: http://localhost:${server.playerPort}  Host: http://localhost:${server.hostPort}`);

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
