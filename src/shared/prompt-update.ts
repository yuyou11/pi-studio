// A hidden custom message that restates the session's mutable prompt sections after one of them
// changes on a model route that cannot take in-history system updates. The leading system prompt
// keeps the values it was built with, so appending this message is what preserves the provider's
// prefix cache; it is only written when the sections actually differ.
export const PROMPT_UPDATE_CUSTOM_TYPE = 'pi-desktop-prompt-update';
