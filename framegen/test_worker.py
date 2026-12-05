import unittest
from pathlib import Path
import uuid

from worker import ROOT, validate_request


class RequestBoundary(unittest.TestCase):
    def test_only_bounded_rig_frames_and_generated_output_paths(self):
        target = str(ROOT / "output/companion" / f"{uuid.uuid4()}.webm")
        valid = {"id": 1, "frames": ["test"], "output": target}
        frames, path = validate_request(valid)
        self.assertEqual(frames, ["test"])
        self.assertEqual(path, Path(target).resolve())
        for changes in [{"frames": []}, {"frames": ["x"] * 241}, {"frames": ["x" * 256001]},
                        {"id": True}, {"output": str(ROOT / "README.md")},
                        {"output": str(ROOT / "output/companion/no-uuid.webm")}]:
            with self.subTest(changes=list(changes)), self.assertRaises(ValueError):
                validate_request({**valid, **changes})


if __name__ == "__main__":
    unittest.main()
