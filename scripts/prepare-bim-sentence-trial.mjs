import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { evaluateRetelling, prepareSentenceTrial } from '../research/bim-sentence-study.mjs';

const jsonFile = async file => JSON.parse(await readFile(file, 'utf8'));
const [first, second, third, fourth] = process.argv.slice(2);
try {
  if (first === '--assess' && second && third && fourth) {
    const [key, retelling, coding] = await Promise.all([second, third, fourth].map(jsonFile));
    console.log(JSON.stringify(evaluateRetelling(key, retelling, coding), null, 2));
  } else {
    if (!first || !second || !third || path.resolve(second) === path.resolve(third)) {
      throw Error('Usage: node scripts/prepare-bim-sentence-trial.mjs CASE.json VIEWER.json PRIVATE-KEY.json');
    }
    const template = await jsonFile(first);
    const { viewer, key } = await prepareSentenceTrial(template, file => readFile(path.resolve(path.dirname(first), file)));
    // Never replace an earlier trial or its record when compiling a revision.
    await writeFile(third, JSON.stringify(key, null, 2), { flag: 'wx' });
    await writeFile(second, JSON.stringify(viewer), { flag: 'wx' });
    console.log(`Prepared blind BIM trial ${viewer.trialId}. Share the viewer file with the observer.`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
