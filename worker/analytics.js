// Umami (Frakta's analytics) for attendless.app. The build writes these values into index.html's tracker tag, and
// the Worker accepts events only for this website ID, so both always agree.
export const ANALYTICS_WEBSITE_ID = '61b5611c-f269-4746-8dfc-5798e7a4ca1b'
// The tracker sends nothing on other hostnames: workers.dev, local servers, tests.
export const ANALYTICS_DOMAINS = ['attendless.app', 'www.attendless.app']
