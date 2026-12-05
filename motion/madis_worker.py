"""Serve one caption at a time over the motion bridge's JSON-lines protocol."""
import contextlib
import json
import sys
import traceback

from worker import emit, request_text


def main():
    try:
        with contextlib.redirect_stdout(sys.stderr):
            from madis import load_madis
            generate = load_madis()
    except Exception:
        traceback.print_exc(file=sys.stderr)
        emit({"type": "error", "error": "MaDiS could not start. Check CUDA, installed How2Sign weights and motion-worker.log."})
        return 1
    emit({"type": "ready", "model": "MaDiS How2Sign", "poseProfile": "smplx-offsets"})
    for line in sys.stdin:
        serial = None
        try:
            message = json.loads(line)
            serial = message["id"]
            text = request_text(message)
            with contextlib.redirect_stdout(sys.stderr):
                clip, _ = generate(text)
            emit({**clip, "id": serial, "language": "ASL"})
        except Exception:
            traceback.print_exc(file=sys.stderr)
            emit({"id": serial, "error": "MaDiS could not generate motion for this caption."})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
