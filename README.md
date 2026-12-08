# Bid work tracker

A small, dependency-free web app for tracking the remaining work on a bid as a team. It is hosted on GitHub Pages; the task data lives in a **separate private repository**, so this public repository contains code only.

- **Live app:** https://dilnuka.github.io/bid-work-tracker/
- Open it with the data repository in the link, e.g. `https://dilnuka.github.io/bid-work-tracker/#repo=OWNER/DATA-REPO`, then sign in with your own GitHub token.

## Two ways to open it

1. **Share link, no login** – `#api=https://NAME.workers.dev&key=SECRET`. A small Cloudflare Worker keeps the GitHub token as a secret and checks the key in the link; people only enter a display name, which is recorded with their changes. Anyone with the link can view and edit, so share it only inside the team. Changing the Worker's `LINK_KEY` cuts off old links.
2. **GitHub sign-in** – `#repo=OWNER/DATA-REPO`, then each person signs in with their own GitHub token (below).

## How it works

| | |
|---|---|
| Data | `data/tracker.json` in a private repository that the team are collaborators on |
| Sign-in | Each person pastes their own GitHub personal access token. It is kept in the browser (session only unless *Remember on this device* is ticked) and sent only to `api.github.com`. |
| Saving | Edits save automatically about 1.5 s after you stop typing. Each save is one commit through the GitHub Contents API, authored by the person who made it. |
| Concurrent edits | Before every save the app fetches the latest file and re-applies only the fields you changed, so two people editing different fields or tasks never overwrite each other. On a write conflict it retries. |
| Live updates | The app checks for changes every 45 seconds and when the tab regains focus. |
| Access control | Whoever can read the private repository can read the tracker; whoever can push can edit. Everyone else sees nothing. |

Views: **Overview** (deadline, KPIs, checkpoint map, items needing attention), **Board** (drag cards between status columns), **List** (grouped, filterable, inline status, CSV / Excel export), **Decisions**, **Reference** and **Activity** (commit history).

Keyboard: `/` search, `N` new task, `Esc` close the task panel.

## Token

- Collaborators on a personal repository: [classic token](https://github.com/settings/tokens/new?scopes=repo&description=Bid%20work%20tracker) with the `repo` scope and a 30-day expiry.
- Repository owner, or repositories in an organisation: a [fine-grained token](https://github.com/settings/personal-access-tokens/new) limited to the data repository with *Contents: Read and write*.

Revoke the token when the work is over.

## Develop locally

No build step. Serve the folder and add `?dev` on localhost to load a local `dev-data.json` (git-ignored) instead of GitHub:

```
python -m http.server 8080
# open http://localhost:8080/?dev
```

Data format and validation rules are documented in the data repository's README (`scripts/validate.py`).

## Security notes

- A Content Security Policy limits scripts to this origin and network calls to `api.github.com`.
- All task text is escaped before it is shown.
- The page is marked `noindex`.
