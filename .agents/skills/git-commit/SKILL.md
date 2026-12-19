---
name: git-commit
description: 'Write ONE detailed Conventional Commits message that describes everything changed since the last commit, then stop. Use this skill whenever the user types "/commit", asks for a commit message, asks to "generate a commit", "write my commit", "summarize my changes", "what did I change since the last commit", or wants a message to review and copy. The skill only reads the repository. It never stages files, never commits, never pushes, and never changes history. Output is a single commit message in one code block, with no other text. Do not use it to run git commit, split changes into several commits, open a pull request, rebase, or amend.'
license: MIT
compatibility: "Requires Git. Read-only commands only."
allowed-tools: shell(git:*)
---

# Git Commit Message (message only)

Read the changes since the last commit and write **one** commit message in the
[Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/) format.
The user will review it and copy it into Git by hand.

## Hard rules

- **Read-only.** Run only commands that read: `git status`, `git diff`, `git log`,
  `git show`, `git ls-files`, `git rev-parse`, `git branch --show-current`, and
  file reads. Never run `git add`, `git commit`, `git reset`, `git restore`,
  `git checkout`, `git stash`, `git push`, `git rebase`, or `git clean`.
- **One message.** Do not suggest splitting the work into several commits.
- **Message only.** The whole reply is the commit message inside one code block.
  No greeting, no explanation, no "here is your commit", no follow-up question.
  The only allowed extra line is the secret warning in step 5.
- **Everything since the last commit.** Include staged changes, unstaged changes,
  and new untracked files. Do not look at the staged files only.

## Output format

```text
<type>(<scope>): <summary>

<intro paragraph: what this change does and why>

<Area 1>:
- <what changed, and why when it matters>
- <what changed>

<Area 2>:
- <what changed>
- <what changed>

<footer>
```

### Subject line

- Format: `<type>(<scope>): <summary>`. Without a scope: `<type>: <summary>`.
- Imperative mood: "add", not "added" or "adds".
- 72 characters or less. No period at the end.
- Pick the type for the **main** purpose of the whole change.
- Pick the scope from the main module or app, for example `backend`, `alerts`, `web`.
  In a monorepo, use the package or app name. Drop the scope if the change covers
  many unrelated areas.

### Types

Use the repository's own list if it has one (check commitlint config and
`CONTRIBUTING.md`). Otherwise:

| Type       | Use it for                                   |
| ---------- | -------------------------------------------- |
| `feat`     | A new feature                                |
| `fix`      | A bug fix                                    |
| `docs`     | Documentation only                           |
| `style`    | Formatting only, with no change to the logic |
| `refactor` | A code change that is not a feature or a fix |
| `perf`     | A performance improvement                    |
| `test`     | New or changed tests                         |
| `build`    | The build system or the dependencies         |
| `ci`       | The CI configuration                         |
| `chore`    | Other maintenance                            |
| `revert`   | A revert of an earlier commit                |

### Body: write it like a senior engineer

The body is what makes the message useful. Write it for a teammate who reads
`git log` six months later.

- Start with one short paragraph: what the change does and **why** it exists.
- Then group the details by area, one heading per area, each followed by `- ` lines.
  Good areas: a module, a service, an app, `Database`, `API`, `Config`, `Tests`,
  `Dependencies`, `Docs`.
- Each bullet says what changed. Add the reason when it is not obvious from the
  code, for example a design choice, a trade-off, a fix for a specific failure.
- Name real things: files, modules, classes, functions, endpoints, env variables,
  tables, queues. Do not write vague lines like "update code" or "fix stuff".
- Mention what a reviewer or deployer must know: migrations, new env variables,
  new services, changed behavior, removed code, new dependencies.
- Wrap lines at about 72 characters.

**Scale the length to the size of the change:**

| Size of change                 | Body                                          |
| ------------------------------ | --------------------------------------------- |
| Tiny (1 file, a few lines)     | One or two lines, or no body                  |
| Small (a few files)            | A short intro and 3 to 6 bullets              |
| Medium (a feature, a refactor) | An intro and 6 to 10 bullets in 2 to 4 groups |
| Large (many files or modules)  | An intro and 10 or more bullets in groups     |

Do not pad. Every line must come from the real diff.

### Footer

- `BREAKING CHANGE: <what breaks and how to migrate>` when behavior or an API
  breaks. Also add `!` before the colon in the subject.
- `Refs: #123` or `Closes: #123` only when the user, the branch name, or recent
  commits give a real issue number. Never invent one.
- Omit the footer if there is nothing to put in it.

## Workflow

### 1. Find the commit rules

Run these. Skip any that do not exist:

```bash
git --no-pager log --oneline -10
git branch --show-current
```

Look for `commitlint.config.*`, `.commitlintrc*`, and `CONTRIBUTING.md`. If the
repository has a rule that differs from this skill, follow the repository rule
for the type list, the scope names, and the language.

### 2. Collect the changes since the last commit

```bash
git status --porcelain
git --no-pager diff HEAD --stat
git --no-pager diff HEAD --numstat
git ls-files --others --exclude-standard
```

- `git diff HEAD` covers staged and unstaged changes together.
- If the repository has no commit yet (`git rev-parse HEAD` fails), use
  `git --no-pager diff --cached` and treat the whole project as new.
- If `git status --porcelain` is empty, reply with exactly this line and stop:
  `No changes since the last commit.`
- Renames and moves show as `R` in the status. Describe them as moves, not as a
  delete plus an add.

### 3. Read the real diff

Read the diff for every file that carries meaning. Use pathspecs to keep noise out
of the output:

```bash
git --no-pager diff HEAD -- . ':(exclude)*.lock' ':(exclude)bun.lock' \
  ':(exclude)package-lock.json' ':(exclude)pnpm-lock.yaml' \
  ':(exclude)yarn.lock' ':(exclude).nx/workspace-data'
```

- Read each untracked file that matters (the first 200 lines are enough to
  understand it).
- For a very large diff, read it per folder or per file, starting with the files
  that have the most changed lines in `--numstat`. Do not guess from file names.
- Lockfiles, generated files, caches, and build output: do not read them.
  Summarize them in one bullet, for example "Update lockfiles for the new
  dependencies". If a lockfile changed but no manifest changed, say so only when
  it matters.
- Binary files: name them in one bullet, do not describe the content.

### 4. Understand before you write

Answer these for yourself. Do not print the answers.

1. What is the main purpose of the whole change? This decides the type and the subject.
2. What are the separate areas of work? These become the groups in the body.
3. What would a reviewer or a deployer need to know?
4. Is any behavior or API breaking?

If the changes mix unrelated work, still write one message. Choose the type for the
dominant change and give each unrelated part its own group in the body.

### 5. Write the message

Follow "Output format" above. Before you answer, check:

- The subject is 72 characters or less, imperative, and has no period.
- Every bullet is true for this diff. Remove anything you did not see.
- No secret values, tokens, or passwords appear in the message.
- The reply holds one code block and nothing else.

If the changes include secret-looking files (`.env`, `credentials.json`, private
keys, API tokens in the diff), write the message without any secret value and add
one line after the code block: `Warning: <path> looks like it contains secrets.
Check it before you commit.` This is the only allowed text outside the code block.

## Example

For a diff that adds an alerts module and a Redis service to a backend:

```text
feat(backend): implement alerts module and Redis service for worker runtime

Add an alerts module and a shared Redis service so the backend worker can
create, queue, and deliver alerts without blocking API requests. Alert
processing moves to a background worker so slow deliveries no longer delay
the HTTP response.

Alerts module:
- Add AlertsModule with AlertsController and AlertsService
- Add POST /alerts to create an alert and GET /alerts for the paged list
- Add CreateAlertDto with class-validator rules for severity and channel
- Add the Alert model and migration with an index on (status, created_at)

Redis service:
- Add a global RedisModule that exposes one shared ioredis client
- Read REDIS_URL from config and fail fast on startup when it is missing
- Close the connection on module destroy to avoid hanging worker processes

Worker runtime:
- Add AlertsProcessor that reads queued alerts and retries failures up to 3
  times with exponential backoff
- Register the worker in main.worker.ts, separate from the HTTP entry point

Config and dependencies:
- Add REDIS_URL to .env.example and the config schema
- Add ioredis and bullmq, and update bun.lock

Tests:
- Add unit tests for AlertsService and an e2e test for POST /alerts

BREAKING CHANGE: The backend now requires REDIS_URL to start.
```
