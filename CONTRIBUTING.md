# Contributing

## Setup

1. Install Node 22.13 or newer.
2. Run `npm install`.
3. Run `cp .env.example .env` and fill in your values.
4. Run `npm run dev`. It starts Next.js on port 3000.

## Checks

Run `npm run check` before you open a pull request. It runs the typecheck, the Biome lint, the prose check, `npm test` and `npm audit`. CI runs the same steps and also runs `npm run build`. `npm test` runs the tests in `tests/` against an in-memory SQLite database, a fake Sent client and local stand-in servers, so it never calls the Sent API and needs no key. Set `TEST_DATABASE_URL` to a Postgres connection string to run the same tests against the Postgres store, which empties every app table before each test.

The prose check (`npm run lint:prose`) fails on dashes, stock marketing words, "not just X but Y" phrasing, placeholder names and bold-label bullets. It is a local pattern check and not a statistical AI detector, so it catches the habits that make text read as machine-written. Add `lint-prose: ignore` to a line that has to stay as it is.

## Pull requests

- Make one change per pull request.
- Explain why the change is needed, not only what it does.
- Do not write a `whsec_` signing secret as one literal, even a fake one: secret scanning flags it. Build it at run time with `fakeWhsec` from `tests/fake-secret.ts`. `tests/secret-literals.test.ts` fails if a tracked file holds one.
- Keep the existing style: strict TypeScript, no comments unless they are needed, and plain wording in docs and UI text.

## Reporting security issues

Open a private security advisory on GitHub. Do not file a public issue that contains credentials or phone numbers.
