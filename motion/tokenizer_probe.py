"""Check the tested English prompts against the original SentencePiece file."""
import json
import os
from pathlib import Path
os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1')
from transformers import AutoTokenizer
import sentencepiece as spm

root = Path(__file__).resolve().parents[1]
tokenizer = AutoTokenizer.from_pretrained(root / 'models/mt5', use_fast=True, local_files_only=True)
original = spm.SentencePieceProcessor(model_file=str(root / 'models/mt5/spiece.model'))
results = []
for path in sorted((root / 'output/model-quality').glob('*-prompt.txt')):
    prompt = path.read_text(encoding='utf8')
    fast = tokenizer.encode(prompt)
    expected = original.encode(prompt, out_type=int) + [tokenizer.eos_token_id]
    results.append({'file': path.name, 'tokens': len(fast), 'identicalToSentencePiece': fast == expected})
report = {'scope': 'The eight diagnostic prompts only; no claim about every possible input.',
          'tokenizerClass': type(tokenizer).__name__, 'modelClass': type(tokenizer.backend_tokenizer.model).__name__,
          'results': results, 'passed': len(results) == 8 and all(item['identicalToSentencePiece'] for item in results)}
(root / 'output/model-quality/tokenizer-report.json').write_text(json.dumps(report, indent=2), encoding='utf8')
print(json.dumps(report))
assert report['passed'], 'Fast-tokenizer IDs differ from the original SentencePiece model.'
