"""Compare current and official prompt construction without the Avatar or YouTube."""
import hashlib
import argparse
import json
import math
import os
from pathlib import Path
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1")
sys.path.insert(0, str(ROOT / "tmp/robostar-src"))
import numpy as np
import torch
from loading import load_models
from robostar.representation import denormalize_motion, resample_linear
from robostar.retrieval import extract_keywords


def movement(array):
    delta = np.diff(array, axis=0)
    return float(np.sqrt(np.mean(delta ** 2))) if len(delta) else 0.0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--dtype', choices=['bf16', 'float32'], default='bf16')
    parser.add_argument('--output', type=Path, default=ROOT / 'output/model-quality')
    parser.add_argument('--seconds', type=float, help='Use the official explicit duration mode instead of the predicted duration.')
    args = parser.parse_args()
    if args.seconds is not None and (not math.isfinite(args.seconds) or not 0.2 <= args.seconds <= 20):
        parser.error('--seconds must be between 0.2 and 20')
    output = args.output.resolve(); output.mkdir(parents=True, exist_ok=True)
    dictionary_file = ROOT / 'output/model-quality/word2code.json'
    digest = hashlib.sha256(dictionary_file.read_bytes()).hexdigest()
    if digest != "c040cc5b88ea8fdc2fea322f0a147e06e864423e711983ca792c3ef5b2095abf":
        raise ValueError("Dictionary does not match the pinned release checked for this probe.")
    dictionary = json.loads(dictionary_file.read_text(encoding="utf8"))
    torch.set_num_threads(4)
    torch.manual_seed(20260703)
    started = time.perf_counter()
    generator, vocab, tokenizer = load_models(ROOT / "models/robostar", ROOT / "models/mt5", torch.bfloat16 if args.dtype == 'bf16' else torch.float32)
    mean = np.load(ROOT / "models/robostar/stats/mean133.npy", allow_pickle=False)
    std = np.load(ROOT / "models/robostar/stats/std133.npy", allow_pickle=False)
    expected = json.loads((ROOT / "models/robostar/generator/vocab.json").read_text())
    contract = {key: int(getattr(vocab, key)) == int(expected[key]) for key in ("vocab_size", "en_asl_id", "pad_id", "eos_id")}
    codes = [*vocab.body_code_to_id, *vocab.left_code_to_id, *vocab.right_code_to_id]
    contract["motion_token_ids_contiguous"] = codes == list(range(vocab.en_asl_id + 1, vocab.vocab_size))
    contract["motion_symbols_atomic"] = all(len(vocab.tokenizer.encode(token, add_special_tokens=False)) == 1 for token in [*vocab.body_tokens, *vocab.left_tokens, *vocab.right_tokens])
    report = {"scope": "Actual pinned model, CUDA, no Avatar mapping. Numeric movement/prompt sensitivity is not a measure of ASL correctness.", "dtype": args.dtype, "lengthMode": "seconds" if args.seconds is not None else "predicted", "requestedSeconds": args.seconds, "loadSeconds": round(time.perf_counter() - started, 3), "vocabularyChecks": contract, "dictionaryEntries": len(dictionary), "dictionarySha256": digest, "results": [], "comparisons": []}
    explicit = None if args.seconds is None else torch.tensor([min(generator.cfg.max_motion_tokens, math.ceil(args.seconds * 20 / 4))], dtype=torch.long, device='cuda')
    arrays = {}
    samples = [("hello", "Hello."), ("thanks", "Thank you."), ("book", "Please open the book."), ("plan", "A person explains the plan.")]
    for name, text in samples:
        for mode in ("raw", "official"):
            keywords = extract_keywords(text, dictionary, 3) if mode == "official" else []
            prompt = vocab.retrieval_prompt(text, keywords, dictionary) if mode == "official" else text
            tokens_before_limit = len(vocab.tokenizer.encode(prompt))
            encoded = vocab.encode_text([prompt], generator.cfg.max_source_length)
            inputs, attention = encoded["input_ids"].to("cuda"), encoded["attention_mask"].to("cuda")
            began = time.perf_counter()
            with torch.inference_mode():
                generated = generator.generate(inputs, attention, explicit, do_sample=False)
                length = int(generated["full_lengths"][0].item())
                ids = {part: generated["final_codes"][part][0:1, :length] for part in ("body", "left", "right")}
                normalized = tokenizer.decode(ids)[0].float().cpu().numpy().astype(np.float32)
                if args.seconds is not None and len(normalized) != round(args.seconds * 20):
                    normalized = resample_linear(normalized, round(args.seconds * 20))
                motion = denormalize_motion(normalized, mean, std)
            if not np.isfinite(motion).all():
                raise ValueError("Non-finite model output")
            item = {"sample": name, "mode": mode, "text": text, "keywords": keywords, "promptTokens": tokens_before_limit, "truncated": tokens_before_limit > generator.cfg.max_source_length, "frames": len(motion), "motionSeconds": len(motion) / 20, "generationSeconds": round(time.perf_counter() - began, 3), "normalizedMovementRms": movement(normalized), "normalizedHandMovementRms": movement(normalized[:, 30:120]), "codes": {part: value[0].cpu().tolist() for part, value in ids.items()}}
            arrays[(name, mode)] = normalized
            clip = {"format": "motion133", "fps": 20, "frames": motion.tolist(), "text": text, "accuracyReviewed": False, "promptMode": mode}
            (output / f"{name}-{mode}.json").write_text(json.dumps(clip, allow_nan=False), encoding="utf8")
            (output / f"{name}-{mode}-prompt.txt").write_text(prompt, encoding="utf8")
            report["results"].append(item)
            print(json.dumps({key: value for key, value in item.items() if key != "codes"}), flush=True)
            del generated, ids, inputs, attention, encoded
            torch.cuda.empty_cache()
    for name, _ in samples:
        first, second = arrays[(name, "raw")], arrays[(name, "official")]
        count = min(len(first), len(second))
        report["comparisons"].append({"sample": name, "alignedPrefixNormalizedRmsDifference": float(np.sqrt(np.mean((first[:count] - second[:count]) ** 2)))})
    for mode in ("raw", "official"):
        reference = arrays[("hello", mode)]
        report.setdefault("textSensitivity", []).append({"mode": mode, "versusHello": {name: float(np.sqrt(np.mean((reference[:min(len(reference), len(arrays[(name, mode)]))] - arrays[(name, mode)][:min(len(reference), len(arrays[(name, mode)]))]) ** 2))) for name, _ in samples[1:]}})
    (output / "probe-report.json").write_text(json.dumps(report, indent=2, allow_nan=False), encoding="utf8")
    print("Completed eight real inference runs; ASL meaning remains unreviewed.", flush=True)


if __name__ == "__main__":
    main()
