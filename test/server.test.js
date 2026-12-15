import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { io } from 'socket.io-client';
import { createQuizServer } from '../src/server.js';

const examples = path.resolve(import.meta.dirname, '../examples');

describe('server', () => {
  let server;
  let dataDir;
  const sockets = [];

  before(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quiz-server-'));
    server = await createQuizServer({ quizDir: examples, dataDir, playerPort: 0, hostPort: 0, listenHost: '127.0.0.1' });
  });

  after(async () => {
    for (const socket of sockets) socket.close();
    await server.close();
    await fs.rm(dataDir, { recursive: true });
  });

  function connect(port, auth = {}) {
    const socket = io(`http://127.0.0.1:${port}`, { auth, transports: ['websocket'], forceNew: true });
    sockets.push(socket);
    const states = [];
    socket.on('state', (s) => states.push(s));
    const next = (predicate) =>
      new Promise((resolve) => {
        const found = states.findLast(predicate);
        if (found) return resolve(found);
        const listener = (s) => predicate(s) && (socket.off('state', listener), resolve(s));
        socket.on('state', listener);
      });
    const send = (event, payload = {}) => socket.emitWithAck(event, payload);
    return { socket, states, next, send };
  }

  const player = (url) => fetch(`http://127.0.0.1:${server.playerPort}${url}`);

  it('runs a whole quiz from lobby to shared results', async () => {
    const host = connect(server.hostPort);
    await host.next((s) => s.phase === 'idle' && s.quizzes.length === 1);

    // Players can't use host actions: the player port simply has no such handlers
    const sneaky = connect(server.playerPort);
    await sneaky.next((s) => s.phase === 'idle');
    await assert.rejects(sneaky.socket.timeout(200).emitWithAck('open', { quizId: 'example-quiz' }));
    assert.equal(server.game.state.phase, 'idle');

    assert.deepEqual(await host.send('open', { quizId: 'example-quiz' }), { ok: true });
    const alice = connect(server.playerPort);
    await alice.next((s) => s.canJoin);
    const { token } = await alice.send('register', { name: 'Alice' });
    assert.ok(token);
    await alice.next((s) => s.team?.name === 'Alice');

    assert.deepEqual(await host.send('start'), { ok: true });
    const q1 = await alice.next((s) => s.question?.index === 0);
    assert.equal(q1.question.parts[0].answer, undefined);
    assert.deepEqual(await alice.send('answer', { partId: '0.0', value: 1 }), { ok: true });
    assert.match((await alice.send('answer', { partId: '1.0', value: 'x' })).error, /closed/);

    // Images of questions not yet shown are hidden from players, but not from the host
    await host.send('next');
    const q2 = await alice.next((s) => s.question?.index === 1);
    const image = await player(q2.question.image);
    assert.equal(image.headers.get('content-type'), 'image/webp');
    assert.equal((await player(q2.question.image.replace('/1/q', '/2/q'))).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${server.hostPort}${q2.question.image.replace('/1/q', '/2/q')}`)).status, 200);
    assert.equal((await player('/results.csv')).status, 404);

    // A reload on the same phone (same token) gets the team back
    alice.socket.close();
    const again = connect(server.playerPort, { token });
    const resumed = await again.next((s) => s.question?.index === 1);
    assert.deepEqual(resumed.team, { name: 'Alice', status: 'playing' });
    await again.send('answer', { partId: '1.0', value: 'danmark' });

    await host.send('finish');
    const finished = await host.next((s) => s.phase === 'finished' && s.results.teams[0]?.total === 3);
    assert.equal(finished.results.teams[0].name, 'Alice');

    await host.send('share', { shared: true });
    const shared = await again.next((s) => s.results);
    assert.deepEqual(shared.results.teams[0], { rank: 1, name: 'Alice', perQuestion: [1, 2, 0, 0], total: 3, isMe: true });

    const csv = await (await fetch(`http://127.0.0.1:${server.hostPort}/results.csv`)).text();
    assert.match(csv, /1;Alice;1;2;0;0;3/);

    const closed = await host.send('close');
    assert.match(closed.archived, /example-quiz$/);
    await again.next((s) => s.phase === 'idle' && !s.team);
    assert.equal((await fs.readdir(path.join(dataDir, 'results'))).length, 2);
  });
});
