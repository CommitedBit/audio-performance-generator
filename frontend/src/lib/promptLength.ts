import type { ProviderInfo } from '../api/client';

export function promptLength(provider: ProviderInfo | undefined, prompt: string) {
  const limit = provider?.max_prompt_chars;
  if (!limit || !Number.isSafeInteger(limit) || limit < 1) return;
  // Match Python's code points on the exact submitted string. HTML maxlength
  // counts UTF-16 units and would silently truncate longer saved drafts.
  const count = [...prompt].length;
  return { over: count > limit, label: `${count} of ${limit} characters` };
}
