export async function requestBimSentence(text, signal, { word = false, caption = false } = {}) {
  if (globalThis.chrome?.runtime?.id) {
    const reply = await chrome.runtime.sendMessage({ type: 'companion.bim.sentence', text, word, caption });
    if (signal?.aborted) signal.throwIfAborted();
    if (!reply?.ok) throw Error(reply?.error ?? 'Start the local BIM server to sign a sentence.');
    return reply.plan;
  }
  const response = await fetch('/api/bim/sentence', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, word, caption }), signal,
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return result;
}

export function sentenceProblem(plan) {
  if (plan.status === 'missing-motion') return `Missing or ambiguous BIM signs: ${plan.missing.join(', ')}.`;
  if (plan.status === 'uncertain') return 'The AI couldn’t confirm the sentence meaning. Try rephrasing it.';
  return 'Try a shorter sentence with supported signs, or look up a single term.';
}
