# quiz-app

A live team quiz: teams join from their phones, the host controls the questions, answers are corrected automatically where possible, and the host decides when to share the results.

- **Player app** on port 8083: the only part meant to be exposed to the internet.
- **Host app** on port 8084: keep it on your private network.
- Quizzes are folders with a `quiz.yaml` and images in [quizzes/](quizzes). See [examples/example-quiz](examples/example-quiz/quiz.yaml) for every question type. This repo is public, so committed answers are readable on GitHub.

The full guide (setup on home-unit-x, Tailscale Funnel, quiz format, game rules) is `docs/quiz-instruction.md` in the home-unit-x repo.

## Development

```bash
npm install
npm run dev    # players http://localhost:8083, host http://localhost:8084, quizzes from quizzes/
npm test
```

## Structure

| Path | Contents |
|---|---|
| `src/server.js` | Two HTTP + Socket.IO servers (player and host), image route, CSV export |
| `src/game.js` | Game state machine, teams, answers, scoring, persistence and archiving |
| `src/quizzes.js` | Reading and validating quiz files |
| `public/shared/themes/` | Optional quiz themes (`theme: new-year` in `quiz.yaml`) |
| `src/images.js` | Resizes images for phones and strips EXIF |
| `public/player`, `public/host` | Plain HTML/JS front ends, no build step |
| `test/` | `node:test` unit tests and an end-to-end socket test |
