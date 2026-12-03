# BMSCE LMS practice mirror

Run `npm start` with Node.js 20 or newer, then open [the local dashboard](http://127.0.0.1:8897/dashboard). The bundled preview runs offline and serves only on your computer.

Choose **Start random practice** or open a solve page from **Assigned Problems**. The current question starts the set, and the other letters open different randomly selected questions. The letters stay consistent as you switch between pages in the same browser tab.

The dashboard links to the course catalog, available course pages, the problem bank, and the full archive index. The mirror includes starter code, public examples, and available editorials. Code judging, submissions, and protected videos use the live LMS.

The private repository contains an anonymized preview. Session credentials, account profile details, student grades, and quiz pages are outside the preview data.

## Deploy on Vercel

Connect this repository with the root directory set to the repository root. The committed Vercel configuration creates a Node function for the dashboard, question pages, and assets. It packages the preview data with that function, outside the public static files.

In the Vercel project, add `LMS_PREVIEW_PASSWORD` to the environment you are deploying, then deploy the latest commit. Open `/dashboard` and enter `preview` as the username and the preview password you set. Choose a password separate from your LMS login. Without a configured preview password, the hosted archive remains locked.

## Refresh the local capture

Only capture pages you are authorized to access. Keep the Playwright session and raw capture under the ignored `output/` directory.

```sh
npm install
npx playwright install chromium
npm run extract
npm run capture
node export-lms-preview.mjs output/lms-dynamic output/sanitized-preview
node preview-lms.mjs output/sanitized-preview
```

The extractor reads a locally saved session file named `output/namit_cookie.json`. The export command accepts a new directory and creates a separate sanitized copy.
