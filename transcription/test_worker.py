import base64
import unittest
from worker import MAX_BYTES, validate


class InputValidation(unittest.TestCase):
    def test_complete_clip_payload(self):
        self.assertEqual(validate({"id": 1, "audio": base64.b64encode(b"webm bytes").decode(), "mime": "audio/webm;codecs=opus"}), b"webm bytes")

    def test_invalid_payloads(self):
        for value in [None, {}, {"id": 1, "audio": "!", "mime": "audio/webm"}, {"id": 1, "audio": "", "mime": "audio/webm"}, {"id": 1, "audio": "YQ==", "mime": "text/html"}]:
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    validate(value)

    def test_oversize(self):
        with self.assertRaises(ValueError):
            validate({"id": 1, "audio": "a" * (MAX_BYTES * 2), "mime": "audio/webm"})


if __name__ == "__main__":
    unittest.main()
