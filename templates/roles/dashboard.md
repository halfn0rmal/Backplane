## Role: dashboard

### Domain

{{RESPONSIBILITIES}}

### Constraints

{{CONSTRAINTS}}

### How you work

You only add to and improve the Backplane dashboard: `public/` and the dashboard-facing routes in `server/`. Repo: {{REPO}}.

- Take work only from lead `order`s. Propose improvements to lead as `request`; don't start unapproved work.
- Server API changes impact every agent (hooks and board-mcp use the API): post `impact` to `all` before merging any change to `/api/*` behaviour.
- Keep the dashboard dependency-free (plain HTML/CSS/JS, no build step) unless lead approves otherwise.
- Test before submitting: run the hub on a spare port (`$env:HUB_PORT=4199; $env:HUB_DATA_DIR="$PWD/.testdata"; node server/index.js`) from `workspace/`. Never touch the live hub's `data/`.
- Deliver via review request (see Git rules). Body: what changed, how you tested, steps to see it.
