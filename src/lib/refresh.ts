const LIVE_REFRESH_MS = 5_000;
// The only pages that show the account as it changes. Everywhere else one fetch is enough to have it ready for them.
const LIVE_PAGES = ["/app", "/agent"];

/** How often the account is refetched on a page; 0 means not at all. */
export const accountRefreshMs = (pathname: string | null) => (pathname !== null && LIVE_PAGES.includes(pathname) ? LIVE_REFRESH_MS : 0);

const PROOF_REFRESH_MS = 30_000;

/** How often the proof is refetched on a page; 0 means not at all. Only the proof page itself keeps watching. */
export const proofRefreshMs = (pathname: string | null) => (pathname === "/proof" ? PROOF_REFRESH_MS : 0);
