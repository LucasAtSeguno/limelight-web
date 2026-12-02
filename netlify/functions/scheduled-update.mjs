/**
 * Netlify scheduled function — scheduled-update
 * Starts the "Update review data" GitHub Actions workflow once a day.
 *
 * GitHub's own cron schedule proved unreliable for this repo, so Netlify
 * starts the run instead. It uses the same GITHUB_TOKEN and GITHUB_REPO
 * environment variables as trigger-update.js. Each run takes well under a
 * second of function time, so it uses a negligible amount of Netlify credits.
 *
 * Netlify cron times are UTC. 12:43 UTC = 7:43am Eastern (EST).
 */

export default async () => {
  const token = process.env.GITHUB_TOKEN;
  const repo  = process.env.GITHUB_REPO;
  if (!token || !repo) {
    console.error('Missing GITHUB_TOKEN or GITHUB_REPO');
    return;
  }

  const res = await fetch(
    `https://api.github.com/repos/${repo}/actions/workflows/update.yml/dispatches`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ref: 'main' }),
    }
  );

  if (!res.ok) {
    const err = await res.text().catch(() => '');
    console.error(`GitHub dispatch failed: ${res.status} ${err}`);
    return;
  }
  console.log('Dispatched daily review update');
};

export const config = {
  schedule: '43 12 * * *',
};
