import { bimSpatialNouns, bimSpatialPromptFor, findBimSentenceWord, makeBimSentence } from '../../server/bim-sentence.mjs';

const model = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const answerSchema = {
  type: 'object',
  properties: {
    figure: { type: 'string' }, ground: { type: 'string' }, relation: { type: 'string' },
    order: { type: 'array', items: { type: 'string' } },
  },
  required: ['figure', 'ground', 'relation', 'order'],
};
const reply = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/bim/sentence') return env.ASSETS.fetch(request);
    if (request.method !== 'POST') return reply({ error: 'Use POST to request a BIM sequence.' }, 405);
    if (!request.headers.get('Content-Type')?.startsWith('application/json') ||
        !(Number(request.headers.get('Content-Length')) > 0 && Number(request.headers.get('Content-Length')) <= 4096)) {
      return reply({ error: 'Send a short sentence as JSON.' }, 400);
    }
    const data = await request.json().catch(() => null);
    if (typeof data?.text !== 'string' || !data.text.trim() || data.text.length > 300) {
      return reply({ error: 'Enter a sentence of up to 300 characters.' }, 400);
    }
    const asset = file => env.ASSETS.fetch(new Request(new URL(file, url)));
    try {
      const { entries, spatialObjects = [] } = await (await asset('/index.json')).json();
      const ids = new Map(entries.map(entry => [entry.id, entry]));
      const nouns = new Map(bimSpatialNouns);
      const index = new Map(entries.filter(entry => entry.id.startsWith('mysign-')).map(entry => [entry.label.toUpperCase(), entry]));
      for (const { motionId, gloss, terms } of spatialObjects) {
        const motion = ids.get(motionId);
        if (!motion || index.has(gloss)) continue;
        index.set(gloss, motion);
        for (const term of terms) if (!nouns.has(term)) nouns.set(term, gloss);
      }
      const options = {
        signal: request.signal, caption: data.caption === true, loadIndex: () => index, nouns,
        async loadMotion(entry) {
          const motion = await asset(`/clips/${entry.sha256}.json`);
          if (!motion.ok) throw Error('Motion is unavailable.');
          return motion.json();
        },
        async infer(text) {
          const { success } = await env.CAPTION_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') ?? 'unknown' });
          if (!success) throw Error('rate-limit');
          const { response } = await env.AI.run(model, {
            temperature: 0, max_tokens: 128, response_format: { type: 'json_schema', json_schema: answerSchema },
            messages: [{ role: 'system', content: bimSpatialPromptFor(nouns) }, { role: 'user', content: JSON.stringify(text) }],
          });
          return typeof response === 'string' ? JSON.parse(response) : response;
        },
      };
      return reply(await (data.word === true ? findBimSentenceWord(data.text, options) : makeBimSentence(data.text, options)));
    } catch (error) {
      if (error.message === 'rate-limit') return reply({ error: 'Too many requests. Try again in a minute.' }, 429);
      return reply({ error: 'Couldn’t prepare BIM signing. Try again shortly.' }, 503);
    }
  },
};
