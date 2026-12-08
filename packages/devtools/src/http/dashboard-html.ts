import { DASHBOARD_CLIENT } from './dashboard-client';
import { DASHBOARD_INSPECTORS } from './dashboard-inspectors';
import { DASHBOARD_STYLES } from './dashboard-styles';

export interface DashboardHtmlOptions {
  basePath: string;
  title: string;
  /** Package version shown in the rail and the overview header. */
  version?: string;
}

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** JSON for an inline <script>: `<` is escaped so a value can never close the tag. */
const scriptValue = (value: string): string => JSON.stringify(value).replace(/</g, '\\u003c');

/**
 * Self-contained dashboard page (no external assets). A left rail routes by
 * URL hash between the Overview, Dependency graph, Temporal swarm and
 * Module & environments screens and the inspector tabs; each screen reads
 * the `/api/*` routes of the panels the server mounted (`/api/panels`).
 */
export const renderDashboardHtml = (options: DashboardHtmlOptions): string => {
  const title = escapeHtml(options.title);
  const config = [
    `var BASE = ${scriptValue(options.basePath)};`,
    `var TITLE = ${scriptValue(options.title)};`,
    `var VERSION = ${scriptValue(options.version ?? '')};`,
  ].join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>${DASHBOARD_STYLES}</style>
</head>
<body>
<div class="app">
  <nav class="rail" id="rail" aria-label="DevTools"></nav>
  <main class="page" id="page"></main>
</div>
<script>
${config}
${DASHBOARD_CLIENT}
${DASHBOARD_INSPECTORS}
</script>
</body>
</html>`;
};
