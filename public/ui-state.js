// Pure URL state parser/serializer for Fabric Protocol Lab deep links.

export const VALID_TABS = new Set(["probe", "source", "changes", "inbox"]);

function normalizeTab(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  return VALID_TABS.has(value) ? value : "probe";
}

function normalizeTextParam(raw) {
  const value = String(raw ?? "").trim();
  return value.length > 0 ? value : null;
}

/**
 * Parses location.search into normalized lab UI state.
 * @param {string} search
 */
export function parseLabUiState(search) {
  const params = new URLSearchParams(search || "");
  const embed = params.get("embed") === "1";
  const tab = normalizeTab(params.get("tab"));
  const target = normalizeTextParam(params.get("target"));
  const file = normalizeTextParam(params.get("file"));
  const threadRaw = normalizeTextParam(params.get("thread"));
  const thread = threadRaw && /^[a-f0-9]{16,64}$/i.test(threadRaw) ? threadRaw : null;

  return {
    embed,
    tab,
    target: tab === "probe" ? target : null,
    file: tab === "source" ? file : null,
    thread: tab === "inbox" ? thread : null,
  };
}

/**
 * Serializes lab UI state into a canonical relative URL.
 * @param {{ embed?: boolean, tab?: string, target?: string | null, file?: string | null, thread?: string | null }} uiState
 * @param {string} [pathname]
 */
export function buildLabUiUrl(uiState, pathname = "/") {
  const params = new URLSearchParams();
  if (uiState.embed) params.set("embed", "1");

  const tab = normalizeTab(uiState.tab);
  const target = tab === "probe" ? normalizeTextParam(uiState.target) : null;
  const file = tab === "source" ? normalizeTextParam(uiState.file) : null;
  const threadRaw = tab === "inbox" ? normalizeTextParam(uiState.thread) : null;
  const thread = threadRaw && /^[a-f0-9]{16,64}$/i.test(threadRaw) ? threadRaw : null;

  if (tab !== "probe" || target || file || thread) {
    params.set("tab", tab);
  }
  if (target) params.set("target", target);
  if (file) params.set("file", file);
  if (thread) params.set("thread", thread);

  const qs = params.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}
