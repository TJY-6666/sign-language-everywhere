import { readFile } from 'node:fs/promises';
import { rankByRules, scoreContextRanker, trainContextRanker } from '../research/bim-context-ranker.mjs';

const dataset = JSON.parse(await readFile(new URL('../research/bim-context-cases.json', import.meta.url), 'utf8'));
const trainAndDevelopment = new Set([...dataset.train, ...dataset.development].map(row => row.text));
if (dataset.holdout.some(row => trainAndDevelopment.has(row.text))) throw Error('Holdout sentences must stay out of training and threshold selection.');
const rank = trainContextRanker(dataset.train);

const options = [0.5, 1, 1.5, 2, 2.5, 3, 4].map(threshold => ({
  threshold,
  ...scoreContextRanker(dataset.development, (text, focus) => rank(text, focus, threshold).choice),
}));
const { threshold } = options.sort((a, b) => b.correct - a.correct || a.falseAccepts - b.falseAccepts || b.threshold - a.threshold)[0];

console.log(JSON.stringify({
  data: 'synthetic English right-sense benchmark',
  trainingCount: dataset.train.length,
  developmentCount: dataset.development.length,
  minimumLogScoreMargin: threshold,
  rules: scoreContextRanker(dataset.holdout, rankByRules),
  learned: scoreContextRanker(dataset.holdout, (text, focus) => rank(text, focus, threshold).choice),
}, null, 2));
