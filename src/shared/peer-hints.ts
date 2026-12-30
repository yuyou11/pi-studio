// A hidden session message the desktop kit appends before the prompt once per user turn, with
// the other sessions relevant to that turn's task. Keeping it in history (instead of rebuilding a
// transient insertion before the latest user message on every request) leaves earlier prefixes
// untouched, so the provider's prompt cache stays warm.
export const PEER_HINTS_CUSTOM_TYPE = 'pi-desktop-peer-hints';
