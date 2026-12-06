# BIM sentence study

## Context-ranking benchmark

Run `node scripts/evaluate-bim-context.mjs` to reproduce the comparison. The two candidates describe direction and correctness for English *right*. The synthetic benchmark contains 16 training examples, nine development examples and 19 holdout targets. Development examples determine the learned ranker's abstention threshold. One holdout sentence has two target occurrences.

| Method | Correct outcomes, including correct abstentions | Correct among answered | Answers to out-of-scope cases |
| --- | ---: | ---: | ---: |
| Explicit rules | 17/19 | 10/10 | 0 |
| Trained language-context ranker | 13/19 | 7/8 | 1 |

The learned ranker assigned the correctness sense to *the right to vote*. The lookup UI still lets the reader choose an ambiguous meaning. These results describe the synthetic benchmark. Establish usefulness with new text from BIM users and keep the ability to abstain.

## Blind sentence comprehension

Ask a fluent BIM signer to sign the intended message in their natural order. Keep the recording and consent reference private and use a study ID for the signer. Record the action, agent, patient or object, recipient, place, time and polarity with the signer. Use `null` for information the message does not state. Include contrasts that change the actor and recipient, negate the action or move it to a different time. Record the observed source timing and order. A single continuous motion track is supported when the recording has no natural split.

Create a private `CASE.json` with `source` (`signerId`, `fluencyEvidence`, `consentReference`, `recordingReference`), `meaning` (`agent`, `action`, `patient`, `recipient`, `place`, `time`, `polarity`) and ordered `units`. Each unit has `label`, `motionFile`, `sha256`, `sourceStartMs` and `sourceEndMs`. `polarity` is `affirmative` or `negative`. Motion filenames can be relative to the case file. Use the landmark tracks corresponding to the source recording.

```sh
node scripts/prepare-bim-sentence-trial.mjs CASE.json VIEWER.json PRIVATE-KEY.json
```

Give only `VIEWER.json` to an observer who did not supply the original signing. Open the [local sentence study](http://127.0.0.1:4328/bim-sentence-study.html) using `npm run start:bim`. The observer loads the trial, watches it and records their own retelling before seeing the intended meaning. Responses download as local files. A participant who retells in BIM can enter a reference to a recording made with their consent.

An assessor uses the source meaning and the retelling to create `CODING.json` with a `coderId` and a `judgments` object keyed by the seven meaning fields. Each judgment is `matched`, `different`, `unclear` or `not-stated`. A response passes only when it preserves each stated field and leaves unstated fields unstated. Keep unclear cases visible and preserve the original observer response. Record transition frames from the private key so viewers can distinguish comprehension problems that cluster around a transition.

```sh
node scripts/prepare-bim-sentence-trial.mjs --assess PRIVATE-KEY.json RESPONSE.json CODING.json
```

The local software checks cover playback, blinding and scoring with fixtures. No fluent BIM source contribution or independent human retelling has been recorded for this study.
