// Custom events go to Umami with the page views, through this site's Worker (/_a/*). The tracker tag in index.html
// defines window.umami; where it is missing (a local server, a blocker, a Worker with no analytics secret), nothing
// is sent. Events carry only the properties given here: never room codes, tokens or links.
const demo = new URLSearchParams(location.search).has('demo')

export function track(eventName, props) {
  // Demo-mode rooms are marked, so that the dashboards can leave them out.
  const data = demo ? { ...props, demo: true } : props
  try { window.umami?.track(eventName, data) } catch {}
}
