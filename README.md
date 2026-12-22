# Limelight — Hosted Review Dashboard

A hosted web dashboard for monitoring Shopify App Store reviews across multiple apps. Displays star ratings, week-over-week changes, recent review snippets, and unreplied reviews. Automatically updated via GitHub Actions and deployed on Netlify.

---

## How it works

1. A GitHub Actions workflow runs daily (and on demand) and fetches review data from the Shopify App Store. The daily run is started by a Netlify scheduled function (`netlify/functions/scheduled-update.mjs`, 7:43am Eastern) because GitHub's own cron schedule was unreliable for this repo
2. `update.js` commits the dashboard data to `limelight-data.json` through the GitHub API
3. `track.js` crawls every review page, compares it with the previous run, and the workflow commits the results to `data/`
4. Data commits include `[skip netlify]`, so they never trigger a Netlify deploy or use deploy credits. The dashboard reads `limelight-data.json` from the GitHub API when it loads.

The dashboard also has an **Update** button that triggers the workflow on demand and reloads the data once it completes.

---

## Review change tracking

`track.js` keeps a record of every review, keyed by Shopify's review ID, and logs these events:

| Event | Meaning |
|---|---|
| `new` | A review not seen before. `backdated: true` means its date is more than 14 days old, which can indicate a review that was previously hidden |
| `edited` | The star rating, text, or date changed. `changes` shows before and after |
| `reply_added` / `reply_removed` / `reply_changed` | Our reply appeared, disappeared, or was replaced |
| `removed` | The review was missing from 2 complete crawls in a row, at least 12 hours apart |
| `reinstated` | A review previously marked removed is back |
| `baseline` | The first complete crawl for an app. No other events are logged for that run |

**Guards against false removals:** a crawl only counts as complete when every page loads and the number of reviews found matches the "Reviews (N)" total on the page. Incomplete crawls still log new reviews and edits but never count a review as missing. A review that has been missing for less than 12 hours, or from only one complete crawl, is marked `missing` and goes back to `active` silently if it reappears.

**Alerts:** the workflow's last step, **Check crawl completeness**, runs `node track.js --check`. If any app's crawl was incomplete (for example, Shopify rate-limited it), the step fails with an error naming the app and the reason. GitHub then marks the run as failed and emails you. The tracking data is still committed before this step runs.

**Files in `data/`** (written by the workflow — do not edit by hand):

- `reviews.json` — the archive: one record per review with status (`active`, `missing`, `removed`), first seen, last seen, and latest text
- `events.json` — the change log, newest first
- `summary.json` — a small file for the dashboard: counts per app, currently removed reviews, and the latest 50 events

---

## Search & category rankings

`rankings.js` runs at the end of each `track.js` run. For every search term and category page in `rankings-config.json`, it pages through the App Store results (top 120) and records Seguno Email Marketing's position. History is saved to `data/rankings.json`, one entry per day per term, and shown in the dashboard's **Search rankings** section.

**To add, remove or change a term**, edit `rankings-config.json` (in VS Code or on github.com) and commit with `[skip netlify]`. The next run picks it up.

- A new term starts its history from its first run.
- A removed term keeps its history but is hidden from the dashboard. Adding it back continues the same history.
- Rewording a term counts as a new term.

A category's `goal` sets the target rank shown on its dashboard card, and the card gets a highlight when the goal is reached. Positions are logged-out, US-English results with ads excluded, so they may differ slightly from what a signed-in merchant sees. A failed ranking check shows as a warning on the workflow run but doesn't fail it.

---

## Tracked apps

- Seguno Email Marketing
- Bulk Discount Code Bot
- Canva Connect

---

## Repo structure

```
├── index.html                          # The dashboard
├── limelight-data.json                 # Review data (auto-updated by workflow)
├── update.js                           # Fetch/parse/commit script (runs in GitHub Actions)
├── track.js                            # Full crawl + review change tracking
├── rankings.js                         # Search & category ranking checks (run by track.js)
├── rankings-config.json                # Search terms and category pages to rank
├── data/                               # Tracking archive, event log, summary (auto-updated)
├── netlify.toml                        # Netlify configuration
├── package.json
├── .github/workflows/update.yml        # Scheduled + on-demand GitHub Actions workflow
├── netlify/functions/trigger-update.js # Serverless function for the Update button
└── netlify/functions/scheduled-update.mjs # Daily scheduled trigger for the workflow
```

---

## Setup

### Prerequisites
- A GitHub account
- A Netlify account

### Steps

**1. Push this repo to GitHub**
Create a new repository and push the contents of this folder, including the hidden `.github` directory.

**2. Generate a GitHub personal access token**
Go to `github.com/settings/tokens` and create a token with `repo` scope. Save it — you'll use it in steps 3 and 6.

**3. Add GitHub Actions secrets**
In the repo: Settings → Secrets and variables → Actions → New repository secret

| Secret name | Value |
|---|---|
| `PERSONAL_ACCESS_TOKEN` | Your GitHub personal access token |
| `NETLIFY_HOOK_URL` | Your Netlify build hook URL (generated in step 5) |

**4. Connect repo to Netlify**
In Netlify: Add new site → Import an existing project → select this repo
- Build command: *(leave blank)*
- Publish directory: `.`

**5. Create a Netlify build hook**
In Netlify: Site configuration → Build & deploy → Build hooks → Add build hook
Name it "GitHub Actions" and copy the URL → add it as `NETLIFY_HOOK_URL` in step 3.

**6. Add Netlify environment variables**
In Netlify: Site configuration → Environment variables

| Variable | Value |
|---|---|
| `GITHUB_TOKEN` | Your GitHub personal access token (same as step 2) |
| `GITHUB_REPO` | Your repo in `username/repo-name` format |

**7. Deploy**
Push any small change to trigger the first Netlify deploy. The dashboard will be live at your Netlify URL.

---

## Configuration

### Changing the update schedule
Edit `.github/workflows/update.yml`. The cron expression controls when the workflow runs:

```yaml
schedule:
  - cron: '17 11 * * *'  # 6:17am Eastern, daily
```

Cron format: `minute hour day month weekday`. Use [crontab.guru](https://crontab.guru) to build expressions. All times are UTC. Removal detection needs regular complete crawls, so keep at least one scheduled run per day.

### Adding or removing tracked apps
Edit the `APPS` array near the top of `update.js`:

```js
const APPS = [
  { id: 'seguno',                   name: 'Seguno Email Marketing', url: 'https://apps.shopify.com/seguno/reviews' },
  { id: 'bulk-discount-generator', name: 'Bulk Discount Code Bot', url: 'https://apps.shopify.com/bulk-discount-generator/reviews' },
  { id: 'canva-connect',           name: 'Canva Connect',          url: 'https://apps.shopify.com/canva-connect/reviews' },
];
```

Also update the `APPS` arrays in `track.js` and `index.html` to match.

### Adjusting the unreplied review cutoff date
In `update.js`, find this line inside `fetchUnreplied`:

```js
const CUTOFF = new Date('2026-01-01');
```

Replace with your desired cutoff date in `YYYY-MM-DD` format.

---

## Notes

- `limelight-data.json` is committed automatically by the workflow — do not edit it manually
- The GitHub personal access token should be rotated periodically (GitHub recommends annually)
- All review data displayed is publicly available on the Shopify App Store
#limelight-web
